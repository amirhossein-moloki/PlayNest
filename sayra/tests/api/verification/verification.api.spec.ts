/* eslint-disable @typescript-eslint/no-explicit-any */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
import app from '../../../src/app';
import { prisma } from '../../../src/config/prisma';
import { generateAccessToken } from '../../../src/modules/auth/auth.tokens';

jest.mock('../../../src/modules/media/storage', () => ({
  getStorageAdapter: () => ({
    upload: jest.fn().mockResolvedValue({
      url: 'https://storage.playnest.test/uploaded-license.jpg',
      key: 'gamingCenters/center_kyc_1/verification/license.jpg',
    }),
  }),
}));

jest.mock('../../../src/config/prisma', () => {
  const mPrisma: any = {
    gamingCenterVerification: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
    },
    platformAdmin: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    gamingCenter: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    auditLog: {
      create: jest.fn(),
    },
    session: {
      findUnique: jest.fn(),
    },
  };
  mPrisma.$transaction = jest.fn((cb: any) => cb(mPrisma));
  return { prisma: mPrisma };
});

describe('KYC Verification Flow API', () => {
  const managerUser = {
    id: 'user_manager_kyc_1',
    fullName: 'Manager Reza',
    phone: '09129876543',
    role: 'MANAGER',
    gamingCenterId: 'center_kyc_1',
    isActive: true,
  };

  const managerToken = generateAccessToken({
    sessionId: 'session_manager_01',
    actorId: managerUser.id,
    actorType: 'USER',
  });

  const platformAdmin = {
    id: 'admin_kyc_01',
    fullName: 'Super Admin',
    phone: '09121111111',
    role: 'ADMIN',
    isActive: true,
    isSuperuser: true,
    totpEnabled: true,
    totpSetupCompleted: true,
  };

  const platformAdminToken = generateAccessToken({
    sessionId: 'session_admin_01',
    actorId: platformAdmin.id,
    actorType: 'PLATFORM_ADMIN',
  });

  const mockVerificationRecord = {
    id: 'verif_100',
    gamingCenterId: 'center_kyc_1',
    status: 'PENDING',
    ownerFullName: 'علی رضایی',
    phoneNumber: '09123456789',
    gamingCenterName: 'گیم نت شتاب',
    nationalCardUrl: 'https://storage.playnest.test/national-id.jpg',
    idWithSelfieUrl: 'https://storage.playnest.test/selfie-with-id.jpg',
    businessLicenseUrl: 'https://storage.playnest.test/license.jpg',
    reviewerAdminId: null,
    rejectionReason: null,
    reviewedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    gamingCenter: {
      id: 'center_kyc_1',
      name: 'گیم نت شتاب',
      slug: 'shetab-game-net',
      verificationStatus: 'PENDING',
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma as any).$transaction = jest.fn((cb: any) => cb(prisma));
  });

  describe('Manager KYC Submission & Status', () => {
    it('POST /api/v1/gamingCenters/:gamingCenterId/verification submits verification with form data & file upload (image <= 5MB)', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);
      (prisma as any).gamingCenter.findUnique.mockResolvedValue({
        id: 'center_kyc_1',
        name: 'گیم نت شتاب',
        verificationStatus: 'NOT_SUBMITTED',
        users: [managerUser],
      });
      (prisma as any).gamingCenterVerification.create.mockResolvedValue({
        ...mockVerificationRecord,
        businessLicenseUrl: 'https://storage.playnest.test/uploaded-license.jpg',
      });
      (prisma as any).gamingCenter.update.mockResolvedValue({
        id: 'center_kyc_1',
        verificationStatus: 'PENDING',
      });

      const validImageBuffer = await sharp({
        create: {
          width: 2,
          height: 2,
          channels: 3,
          background: { r: 20, g: 40, b: 60 },
        },
      })
        .jpeg()
        .toBuffer();

      const res = await request(app)
        .post('/api/v1/gamingCenters/center_kyc_1/verification')
        .set('Authorization', `Bearer ${managerToken}`)
        .field('ownerFullName', 'علی رضایی')
        .field('phoneNumber', '09123456789')
        .field('gamingCenterName', 'گیم نت شتاب')
        .attach('businessLicense', validImageBuffer, { filename: 'license.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.verificationId).toBe('verif_100');
      expect(res.body.data.gamingCenterId).toBe('center_kyc_1');
      expect(res.body.data.status).toBe('PENDING');
      expect(res.body.data.businessLicenseUrl).toBe('https://storage.playnest.test/uploaded-license.jpg');
    });

    it('POST /api/v1/gamingCenters/:gamingCenterId/verification rejects non-image business license files', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);

      const fakePdfBuffer = Buffer.from('fake-pdf-content');

      const res = await request(app)
        .post('/api/v1/gamingCenters/center_kyc_1/verification')
        .set('Authorization', `Bearer ${managerToken}`)
        .field('ownerFullName', 'علی رضایی')
        .field('phoneNumber', '09123456789')
        .field('gamingCenterName', 'گیم نت شتاب')
        .attach('businessLicense', fakePdfBuffer, { filename: 'license.pdf', contentType: 'application/pdf' });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('POST /api/v1/gamingCenters/:gamingCenterId/verification submits via JSON body (backward compatibility)', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);
      (prisma as any).gamingCenter.findUnique.mockResolvedValue({
        id: 'center_kyc_1',
        name: 'گیم نت شتاب',
        verificationStatus: 'NOT_SUBMITTED',
        users: [managerUser],
      });
      (prisma as any).gamingCenterVerification.create.mockResolvedValue(mockVerificationRecord);
      (prisma as any).gamingCenter.update.mockResolvedValue({
        id: 'center_kyc_1',
        verificationStatus: 'PENDING',
      });

      const res = await request(app)
        .post('/api/v1/gamingCenters/center_kyc_1/verification')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          ownerFullName: 'علی رضایی',
          phoneNumber: '09123456789',
          gamingCenterName: 'گیم نت شتاب',
          businessLicenseUrl: 'https://storage.playnest.test/license.jpg',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.verificationId).toBe('verif_100');
      expect(res.body.data.gamingCenterId).toBe('center_kyc_1');
      expect(res.body.data.status).toBe('PENDING');
    });

    it('POST /api/v1/gamingCenters/:gamingCenterId/verification validates invalid phone number', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);

      const res = await request(app)
        .post('/api/v1/gamingCenters/center_kyc_1/verification')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          ownerFullName: 'علی رضایی',
          phoneNumber: '12345',
          gamingCenterName: 'گیم نت شتاب',
          businessLicenseUrl: 'https://storage.playnest.test/license.jpg',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('POST /api/v1/gamingCenters/:gamingCenterId/verification validates missing business license', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);

      const res = await request(app)
        .post('/api/v1/gamingCenters/center_kyc_1/verification')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          ownerFullName: 'علی رضایی',
          phoneNumber: '09123456789',
          gamingCenterName: 'گیم نت شتاب',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('GET /api/v1/gamingCenters/:gamingCenterId/verification allows user to view their verification status', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);
      (prisma as any).gamingCenter.findUnique.mockResolvedValue({
        id: 'center_kyc_1',
        name: 'گیم نت شتاب',
        verificationStatus: 'PENDING',
        verifiedAt: null,
        rejectionReason: null,
      });
      (prisma as any).gamingCenterVerification.findFirst.mockResolvedValue(mockVerificationRecord);

      const res = await request(app)
        .get('/api/v1/gamingCenters/center_kyc_1/verification')
        .set('Authorization', `Bearer ${managerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.gamingCenterId).toBe('center_kyc_1');
      expect(res.body.data.verificationStatus).toBe('PENDING');
      expect(res.body.data.latestVerification.id).toBe('verif_100');
    });

    it('GET /api/v1/gamingCenters/:gamingCenterId/verification displays rejection reason when rejected', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);
      (prisma as any).gamingCenter.findUnique.mockResolvedValue({
        id: 'center_kyc_1',
        name: 'گیم نت شتاب',
        verificationStatus: 'REJECTED',
        verifiedAt: null,
        rejectionReason: 'تصویر پروانه کسب تار و ناخوانا است',
      });
      (prisma as any).gamingCenterVerification.findFirst.mockResolvedValue({
        ...mockVerificationRecord,
        status: 'REJECTED',
        rejectionReason: 'تصویر پروانه کسب تار و ناخوانا است',
      });

      const res = await request(app)
        .get('/api/v1/gamingCenters/center_kyc_1/verification')
        .set('Authorization', `Bearer ${managerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.verificationStatus).toBe('REJECTED');
      expect(res.body.data.rejectionReason).toBe('تصویر پروانه کسب تار و ناخوانا است');
      expect(res.body.data.latestVerification.rejectionReason).toBe('تصویر پروانه کسب تار و ناخوانا است');
    });
  });

  describe('Platform Admin Verification Review & Center ID Visibility', () => {
    beforeEach(() => {
      (prisma as any).session.findUnique.mockResolvedValue({
        id: 'session_admin_01',
        actorId: platformAdmin.id,
        actorType: 'PLATFORM_ADMIN',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 3600 * 1000),
        mfaVerifiedAt: new Date(),
      });
    });

    it('GET /api/v1/platform-admin/verifications lists verification requests including gamingCenterId', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);
      (prisma as any).gamingCenterVerification.findMany.mockResolvedValue([mockVerificationRecord]);
      (prisma as any).gamingCenterVerification.count.mockResolvedValue(1);

      const res = await request(app)
        .get('/api/v1/platform-admin/verifications')
        .set('Authorization', `Bearer ${platformAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.length).toBe(1);
      expect(res.body.data[0].id).toBe('verif_100');
      // Verify gamingCenterId is clearly visible for admin
      expect(res.body.data[0].gamingCenterId).toBe('center_kyc_1');
      expect(res.body.data[0].gamingCenter.id).toBe('center_kyc_1');
      expect(res.body.data[0].ownerFullName).toBe('علی رضایی');
      expect(res.body.data[0].phoneNumber).toBe('09123456789');
    });

    it('POST /api/v1/platform-admin/verifications/:id/approve approves request and activates center', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);
      (prisma as any).gamingCenterVerification.findUnique.mockResolvedValue(mockVerificationRecord);
      (prisma as any).gamingCenterVerification.update.mockResolvedValue({
        ...mockVerificationRecord,
        status: 'APPROVED',
        reviewedAt: new Date(),
        reviewerAdminId: platformAdmin.id,
      });
      (prisma as any).gamingCenter.update.mockResolvedValue({
        id: 'center_kyc_1',
        verificationStatus: 'APPROVED',
      });

      const res = await request(app)
        .post('/api/v1/platform-admin/verifications/verif_100/approve')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send();

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.status).toBe('APPROVED');
      expect(res.body.data.gamingCenterId).toBe('center_kyc_1');
    });

    it('POST /api/v1/platform-admin/verifications/:id/approve accepts optional Sayra baseline rating and trimmed comment', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);
      (prisma as any).gamingCenterVerification.findUnique.mockResolvedValue(mockVerificationRecord);
      (prisma as any).gamingCenterVerification.update.mockResolvedValue({
        ...mockVerificationRecord,
        status: 'APPROVED',
        reviewedAt: new Date(),
        reviewerAdminId: platformAdmin.id,
      });
      (prisma as any).gamingCenter.update.mockResolvedValue({
        id: 'center_kyc_1',
        verificationStatus: 'APPROVED',
        sayraRating: 4.6,
        sayraReviewComment: 'بررسی حضوری تایید شد',
      });

      const res = await request(app)
        .post('/api/v1/platform-admin/verifications/verif_100/approve')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({
          sayraRating: 4.6,
          sayraReviewComment: '  بررسی حضوری تایید شد  ',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect((prisma as any).gamingCenter.update).toHaveBeenCalledWith({
        where: { id: 'center_kyc_1' },
        data: expect.objectContaining({
          verificationStatus: 'APPROVED',
          sayraRating: 4.6,
          sayraReviewComment: 'بررسی حضوری تایید شد',
          sayraRatedByAdminId: platformAdmin.id,
          sayraRatedAt: expect.any(Date),
        }),
      });
    });

    it('POST /api/v1/platform-admin/verifications/:id/reject rejects request with reason', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);
      (prisma as any).gamingCenterVerification.findUnique.mockResolvedValue(mockVerificationRecord);
      (prisma as any).gamingCenterVerification.update.mockResolvedValue({
        ...mockVerificationRecord,
        status: 'REJECTED',
        rejectionReason: 'تصویر پروانه کسب تار و ناخوانا است',
        reviewedAt: new Date(),
        reviewerAdminId: platformAdmin.id,
      });
      (prisma as any).gamingCenter.update.mockResolvedValue({
        id: 'center_kyc_1',
        verificationStatus: 'REJECTED',
        rejectionReason: 'تصویر پروانه کسب تار و ناخوانا است',
      });

      const res = await request(app)
        .post('/api/v1/platform-admin/verifications/verif_100/reject')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({
          rejectionReason: 'تصویر پروانه کسب تار و ناخوانا است',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.status).toBe('REJECTED');
      expect(res.body.data.gamingCenterId).toBe('center_kyc_1');
      expect(res.body.data.rejectionReason).toBe('تصویر پروانه کسب تار و ناخوانا است');
    });

    it('POST /api/v1/platform-admin/verifications/:id/reject validates rejection reason is required', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);

      const res = await request(app)
        .post('/api/v1/platform-admin/verifications/verif_100/reject')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({
          rejectionReason: '  ',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('GET /api/v1/platform-admin/verifications includes NOT_SUBMITTED centers using onboarding fallback and addresses', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);
      (prisma as any).gamingCenterVerification.findMany.mockResolvedValue([mockVerificationRecord]);
      (prisma as any).gamingCenterVerification.count.mockResolvedValue(1);
      (prisma as any).gamingCenter.findMany.mockResolvedValue([
        {
          id: 'center_unsubmitted_1',
          name: 'گیمنت مهدی',
          slug: 'گیمنت-مهدی',
          verificationStatus: 'NOT_SUBMITTED',
          rejectionReason: null,
          createdAt: new Date(Date.now() + 5000),
          updatedAt: new Date(Date.now() + 5000),
          manager: null,
          users: [],
          onboarding: {
            managerFullName: 'مهدی کریمی',
            managerPhone: '+989396821435',
          },
          addresses: [
            {
              city: 'تهران',
              province: 'تهران',
              addressLine: 'خیابان آزادی',
              isPrimary: true,
            },
          ],
        },
      ]);
      (prisma as any).gamingCenter.count.mockResolvedValue(1);

      const res = await request(app)
        .get('/api/v1/platform-admin/verifications')
        .set('Authorization', `Bearer ${platformAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[0].id).toBe('unsubmitted_center_unsubmitted_1');
      expect(res.body.data[0].status).toBe('NOT_SUBMITTED');
      expect(res.body.data[0].ownerFullName).toBe('مهدی کریمی');
      expect(res.body.data[0].phoneNumber).toBe('+989396821435');
      expect(res.body.data[0].gamingCenter.addresses[0].city).toBe('تهران');
    });

    it('GET /api/v1/platform-admin/verifications?status=NOT_SUBMITTED returns only NOT_SUBMITTED items', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);
      (prisma as any).gamingCenterVerification.findMany.mockResolvedValue([]);
      (prisma as any).gamingCenterVerification.count.mockResolvedValue(0);
      (prisma as any).gamingCenter.findMany.mockResolvedValue([
        {
          id: 'center_unsubmitted_2',
          name: 'گیمنت جدید',
          slug: 'new-center-2',
          verificationStatus: 'NOT_SUBMITTED',
          rejectionReason: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          manager: { id: 'mgr_2', fullName: 'سارا احمدی', phone: '09120000002' },
          users: [{ id: 'mgr_2', fullName: 'سارا احمدی', phone: '09120000002' }],
          onboarding: null,
          addresses: [],
        },
      ]);
      (prisma as any).gamingCenter.count.mockResolvedValue(1);

      const res = await request(app)
        .get('/api/v1/platform-admin/verifications?status=NOT_SUBMITTED')
        .set('Authorization', `Bearer ${platformAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].id).toBe('unsubmitted_center_unsubmitted_2');
      expect(res.body.data[0].ownerFullName).toBe('سارا احمدی');
    });

    it('GET/approve/reject work for unsubmitted_<gcId> and return real record after approval', async () => {
      (prisma as any).platformAdmin.findUnique = jest.fn().mockResolvedValue(platformAdmin);
      const unsubmittedCenter = {
        id: 'center_unsubmitted_3',
        name: 'گیمنت آلفا',
        slug: 'alpha-center',
        verificationStatus: 'NOT_SUBMITTED',
        rejectionReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        manager: { id: 'mgr_3', fullName: 'رضا محمدی', phone: '09120000003' },
        users: [{ id: 'mgr_3', fullName: 'رضا محمدی', phone: '09120000003' }],
        onboarding: null,
        addresses: [],
      };

      // 1. Details before approval
      (prisma as any).gamingCenterVerification.findUnique.mockResolvedValueOnce(null);
      (prisma as any).gamingCenterVerification.findFirst.mockResolvedValueOnce(null);
      (prisma as any).gamingCenter.findUnique.mockResolvedValueOnce(unsubmittedCenter);

      const detailBefore = await request(app)
        .get('/api/v1/platform-admin/verifications/unsubmitted_center_unsubmitted_3')
        .set('Authorization', `Bearer ${platformAdminToken}`);

      expect(detailBefore.status).toBe(200);
      expect(detailBefore.body.data.id).toBe('unsubmitted_center_unsubmitted_3');
      expect(detailBefore.body.data.status).toBe('NOT_SUBMITTED');

      // 2. Approve unsubmitted center
      (prisma as any).gamingCenterVerification.findUnique.mockResolvedValueOnce(null);
      (prisma as any).gamingCenter.findUnique.mockResolvedValueOnce(unsubmittedCenter);
      (prisma as any).gamingCenterVerification.findFirst.mockResolvedValueOnce(null);
      (prisma as any).gamingCenterVerification.create.mockResolvedValueOnce({
        id: 'verif_created_3',
        gamingCenterId: 'center_unsubmitted_3',
        status: 'APPROVED',
        reviewedAt: new Date(),
      });
      (prisma as any).gamingCenter.update.mockResolvedValueOnce({
        id: 'center_unsubmitted_3',
        verificationStatus: 'APPROVED',
      });

      const approveRes = await request(app)
        .post('/api/v1/platform-admin/verifications/unsubmitted_center_unsubmitted_3/approve')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send();

      expect(approveRes.status).toBe(200);
      expect(approveRes.body.data.status).toBe('APPROVED');
      expect(approveRes.body.data.gamingCenterId).toBe('center_unsubmitted_3');

      // 3. Details re-fetched with unsubmitted_<gcId> returns real approved record
      (prisma as any).gamingCenterVerification.findUnique.mockResolvedValueOnce(null);
      (prisma as any).gamingCenterVerification.findFirst.mockResolvedValueOnce({
        id: 'verif_created_3',
        gamingCenterId: 'center_unsubmitted_3',
        status: 'APPROVED',
        gamingCenter: { id: 'center_unsubmitted_3', name: 'گیمنت آلفا', verificationStatus: 'APPROVED' },
      });

      const detailAfter = await request(app)
        .get('/api/v1/platform-admin/verifications/unsubmitted_center_unsubmitted_3')
        .set('Authorization', `Bearer ${platformAdminToken}`);

      expect(detailAfter.status).toBe(200);
      expect(detailAfter.body.data.id).toBe('verif_created_3');
      expect(detailAfter.body.data.status).toBe('APPROVED');

      // 4. Reject unsubmitted center
      (prisma as any).gamingCenterVerification.findUnique.mockResolvedValueOnce(null);
      (prisma as any).gamingCenter.findUnique.mockResolvedValueOnce(unsubmittedCenter);
      (prisma as any).gamingCenterVerification.findFirst.mockResolvedValueOnce(null);
      (prisma as any).gamingCenterVerification.create.mockResolvedValueOnce({
        id: 'verif_rejected_3',
        gamingCenterId: 'center_unsubmitted_3',
        status: 'REJECTED',
        rejectionReason: 'نیاز به ارسال پروانه کسب',
        reviewedAt: new Date(),
      });
      (prisma as any).gamingCenter.update.mockResolvedValueOnce({
        id: 'center_unsubmitted_3',
        verificationStatus: 'REJECTED',
      });

      const rejectRes = await request(app)
        .post('/api/v1/platform-admin/verifications/unsubmitted_center_unsubmitted_3/reject')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({ rejectionReason: 'نیاز به ارسال پروانه کسب' });

      expect(rejectRes.status).toBe(200);
      expect(rejectRes.body.data.status).toBe('REJECTED');
      expect(rejectRes.body.data.rejectionReason).toBe('نیاز به ارسال پروانه کسب');
    });
  });

  describe('Public Visibility Enforcement Until Verification Approval', () => {
    it('GET /api/v1/gamingCenters filters by APPROVED status by default', async () => {
      (prisma.gamingCenter.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.gamingCenter.count as jest.Mock).mockResolvedValue(0);

      await request(app).get('/api/v1/gamingCenters');

      expect(prisma.gamingCenter.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isActive: true,
            verificationStatus: 'APPROVED',
          }),
        })
      );
    });

    it('GET /api/v1/public/gamingCenters/:slug returns 404 when center verification is PENDING, REJECTED or NOT_SUBMITTED', async () => {
      (prisma.gamingCenter.findUnique as jest.Mock).mockResolvedValue({
        id: 'center_unverified',
        slug: 'unverified-center',
        isActive: true,
        verificationStatus: 'PENDING',
      });

      const res = await request(app).get('/api/v1/public/gamingCenters/unverified-center');

      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });
  });

  describe('Verification License File Streaming', () => {
    const centerDir = path.resolve('storage', 'gamingCenters', 'center_kyc_1');
    const licenseFile = path.join(centerDir, 'verification', 'license-test.png');
    const localLicenseUrl = 'https://api.sayra-booking.ir/media/gamingCenters/center_kyc_1/verification/license-test.png';

    beforeAll(async () => {
      const pngBuffer = await sharp({
        create: { width: 10, height: 10, channels: 4, background: { r: 10, g: 120, b: 240, alpha: 1 } },
      }).png().toBuffer();
      await fs.mkdir(path.dirname(licenseFile), { recursive: true });
      await fs.writeFile(licenseFile, pngBuffer);
    });

    afterAll(async () => {
      await fs.rm(centerDir, { recursive: true, force: true });
    });

    it('GET /api/v1/gamingCenters/:gamingCenterId/verification/license streams the file with private headers', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(managerUser);
      (prisma.gamingCenter.findUnique as jest.Mock).mockResolvedValue({
        id: 'center_kyc_1',
        name: 'گیم نت شتاب',
        verificationStatus: 'PENDING',
        verifiedAt: null,
        rejectionReason: null,
      });
      (prisma.gamingCenterVerification.findFirst as jest.Mock).mockResolvedValue({
        ...mockVerificationRecord,
        businessLicenseUrl: localLicenseUrl,
      });

      const res = await request(app)
        .get('/api/v1/gamingCenters/center_kyc_1/verification/license')
        .set('Authorization', `Bearer ${managerToken}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^image\/png/);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.body.length).toBeGreaterThan(0);
    });

    it('GET /api/v1/platform-admin/verifications/:id/license streams the file for platform admin', async () => {
      (prisma.platformAdmin.findUnique as jest.Mock).mockResolvedValue(platformAdmin);
      (prisma.gamingCenterVerification.findUnique as jest.Mock).mockResolvedValue({
        ...mockVerificationRecord,
        businessLicenseUrl: localLicenseUrl,
      });

      const res = await request(app)
        .get('/api/v1/platform-admin/verifications/verif_100/license')
        .set('Authorization', `Bearer ${platformAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^image\/png/);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    it('returns 404 when businessLicenseUrl escapes verification directory', async () => {
      (prisma.platformAdmin.findUnique as jest.Mock).mockResolvedValue(platformAdmin);
      (prisma.gamingCenterVerification.findUnique as jest.Mock).mockResolvedValue({
        ...mockVerificationRecord,
        businessLicenseUrl: 'https://api.sayra-booking.ir/media/gamingCenters/center_kyc_1/verification/../../other/secret.png',
      });

      const res = await request(app)
        .get('/api/v1/platform-admin/verifications/verif_100/license')
        .set('Authorization', `Bearer ${platformAdminToken}`);

      expect(res.status).toBe(404);
    });
  });
});
