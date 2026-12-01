/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { Prisma } from '@prisma/client';

/**
 * In-memory relational database engine backed by the real Prisma.dmmf.datamodel.
 * Every query (findUnique, findMany, create, update, updateMany, delete, deleteMany)
 * validates field/relation names against the compiled Prisma schema and enforces
 * foreign-key constraints (Restrict / Cascade / SetNull) in topological order.
 */
function createDmmfRelationalPrismaMock() {
  const models = Prisma.dmmf.datamodel.models;
  const modelByName = new Map(models.map((m) => [m.name, m]));
  const incomingRels = new Map<
    string,
    Array<{
      fromModel: string;
      relName: string;
      fkFields: string[];
      refFields: string[];
      onDelete: 'Cascade' | 'SetNull' | 'Restrict';
    }>
  >();

  for (const m of models) {
    incomingRels.set(m.name, []);
  }
  for (const m of models) {
    for (const f of m.fields) {
      if (f.kind === 'object' && f.relationFromFields && f.relationFromFields.length > 0) {
        const list = incomingRels.get(f.type);
        if (list) {
          // Treat any unspecified relationOnDelete as STRICT Restrict so that every
          // missing Cascade/SetNull is caught unless explicitly handled by repo code.
          const onDelete: 'Cascade' | 'SetNull' | 'Restrict' =
            f.relationOnDelete === 'Cascade'
              ? 'Cascade'
              : f.relationOnDelete === 'SetNull'
              ? 'SetNull'
              : 'Restrict';
          list.push({
            fromModel: m.name,
            relName: f.name,
            fkFields: [...f.relationFromFields],
            refFields: [...(f.relationToFields || ['id'])],
            onDelete,
          });
        }
      }
    }
  }

  let store: Record<string, Array<Record<string, any>>> = {};
  const resetStore = () => {
    store = {};
    for (const m of models) {
      store[m.name] = [];
    }
  };
  resetStore();

  const getModel = (name: string) => {
    const m = modelByName.get(name);
    if (!m) throw new Error(`Unknown Prisma model: ${name}`);
    return m;
  };

  const validateWhere = (modelName: string, where: any) => {
    if (!where || typeof where !== 'object') return;
    const m = getModel(modelName);
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue;
      if (k === 'OR' || k === 'AND' || k === 'NOT') {
        const items = Array.isArray(v) ? v : [v];
        for (const sub of items) validateWhere(modelName, sub);
        continue;
      }
      const field = m.fields.find((f) => f.name === k);
      if (!field) {
        throw new Error(`PrismaClientValidationError: Unknown argument \`${k}\` in where for ${modelName}`);
      }
      if (field.kind === 'object' && v !== null && typeof v === 'object') {
        if (field.isList) {
          for (const op of ['some', 'every', 'none']) {
            if ((v as any)[op]) validateWhere(field.type, (v as any)[op]);
          }
        } else {
          const inner = (v as any).is ?? (v as any).isNot ?? v;
          if (inner && typeof inner === 'object') {
            validateWhere(field.type, inner);
          }
        }
      }
    }
  };

  const validateIncludeOrSelect = (modelName: string, spec: any, isSelect: boolean) => {
    if (!spec || typeof spec !== 'object') return;
    const m = getModel(modelName);
    for (const [k, v] of Object.entries(spec)) {
      if (v === undefined || v === false) continue;
      if (k === '_count' && typeof v === 'object' && v !== null) {
        const countSel = (v as any).select;
        if (countSel && typeof countSel === 'object') {
          for (const ck of Object.keys(countSel)) {
            const cf = m.fields.find((f) => f.name === ck && f.kind === 'object' && f.isList);
            if (!cf) {
              throw new Error(
                `PrismaClientValidationError: Unknown _count relation \`${ck}\` on ${modelName}`
              );
            }
          }
        }
        continue;
      }
      const field = m.fields.find((f) => f.name === k);
      if (!field) {
        throw new Error(
          `PrismaClientValidationError: Unknown field \`${k}\` in ${isSelect ? 'select' : 'include'} for ${modelName}`
        );
      }
      if (typeof v === 'object' && v !== null) {
        if ((v as any).include) validateIncludeOrSelect(field.type, (v as any).include, false);
        if ((v as any).select) validateIncludeOrSelect(field.type, (v as any).select, true);
        if ((v as any).where) validateWhere(field.type, (v as any).where);
      }
    }
  };

  const validateData = (modelName: string, data: any) => {
    if (!data || typeof data !== 'object') return;
    const m = getModel(modelName);
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      const field = m.fields.find((f) => f.name === k);
      if (!field) {
        throw new Error(`PrismaClientValidationError: Unknown argument \`${k}\` in data for ${modelName}`);
      }
      if (v === null && field.isRequired) {
        throw new Error(
          `PrismaClientValidationError: Argument \`${k}\` on ${modelName} must not be null.`
        );
      }
    }
  };

  const matchesScalar = (actual: any, cond: any): boolean => {
    if (cond === undefined) return true;
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
      if (actual instanceof Date && cond instanceof Date) {
        return actual.getTime() === cond.getTime();
      }
      return actual === cond;
    }
    if ('in' in cond && Array.isArray(cond.in)) {
      return cond.in.includes(actual);
    }
    if ('notIn' in cond && Array.isArray(cond.notIn)) {
      return !cond.notIn.includes(actual);
    }
    if ('not' in cond) {
      return !matchesScalar(actual, cond.not);
    }
    if ('equals' in cond) {
      return matchesScalar(actual, cond.equals);
    }
    return false;
  };

  const matchesWhere = (modelName: string, row: Record<string, any>, where: any): boolean => {
    if (!where || typeof where !== 'object') return true;
    const m = getModel(modelName);
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue;
      if (k === 'OR') {
        const arr = Array.isArray(v) ? v : [v];
        if (!arr.some((sub) => matchesWhere(modelName, row, sub))) return false;
        continue;
      }
      if (k === 'AND') {
        const arr = Array.isArray(v) ? v : [v];
        if (!arr.every((sub) => matchesWhere(modelName, row, sub))) return false;
        continue;
      }
      if (k === 'NOT') {
        const arr = Array.isArray(v) ? v : [v];
        if (arr.some((sub) => matchesWhere(modelName, row, sub))) return false;
        continue;
      }
      const field = m.fields.find((f) => f.name === k)!;
      if (field.kind === 'scalar' || field.kind === 'enum') {
        if (!matchesScalar(row[k], v)) return false;
      } else if (field.kind === 'object') {
        if (!field.isList) {
          const fkFields = field.relationFromFields || [];
          const refFields = field.relationToFields || ['id'];
          const fkVal = row[fkFields[0]];
          if (v === null) {
            if (fkVal !== null && fkVal !== undefined) return false;
            continue;
          }
          if (fkVal === null || fkVal === undefined) return false;
          const targetRows = store[field.type] || [];
          const related = targetRows.find((tr) =>
            fkFields.every((fk, idx) => tr[refFields[idx]] === row[fk])
          );
          if (!related) return false;
          const inner = (v as any).is ?? v;
          if (!matchesWhere(field.type, related, inner)) return false;
        } else {
          // List relation
          const targetModel = getModel(field.type);
          const backRel = targetModel.fields.find(
            (tf) => tf.kind === 'object' && tf.relationName === field.relationName
          );
          const fkFields = backRel?.relationFromFields || [];
          const refFields = backRel?.relationToFields || ['id'];
          const children = (store[field.type] || []).filter((cr) =>
            fkFields.every((fk, idx) => cr[fk] === row[refFields[idx]])
          );
          if ((v as any).some && !children.some((c) => matchesWhere(field.type, c, (v as any).some))) {
            return false;
          }
          if ((v as any).none && children.some((c) => matchesWhere(field.type, c, (v as any).none))) {
            return false;
          }
          if ((v as any).every && !children.every((c) => matchesWhere(field.type, c, (v as any).every))) {
            return false;
          }
        }
      }
    }
    return true;
  };

  const applyInclude = (modelName: string, row: Record<string, any>, include: any) => {
    const out: Record<string, any> = { ...row };
    if (!include) return out;
    const m = getModel(modelName);
    for (const [k, v] of Object.entries(include)) {
      if (!v) continue;
      if (k === '_count' && typeof v === 'object' && (v as any).select) {
        const counts: Record<string, number> = {};
        for (const relName of Object.keys((v as any).select)) {
          const rf = m.fields.find((f) => f.name === relName)!;
          const tm = getModel(rf.type);
          const back = tm.fields.find(
            (tf) => tf.kind === 'object' && tf.relationName === rf.relationName
          );
          const fk = back?.relationFromFields?.[0];
          const ref = back?.relationToFields?.[0] || 'id';
          counts[relName] = fk
            ? (store[rf.type] || []).filter((cr) => cr[fk] === row[ref]).length
            : 0;
        }
        out._count = counts;
        continue;
      }
      const rf = m.fields.find((f) => f.name === k);
      if (!rf || rf.kind !== 'object') continue;
      if (rf.isList) {
        const tm = getModel(rf.type);
        const back = tm.fields.find(
          (tf) => tf.kind === 'object' && tf.relationName === rf.relationName
        );
        const fk = back?.relationFromFields?.[0];
        const ref = back?.relationToFields?.[0] || 'id';
        out[k] = fk ? (store[rf.type] || []).filter((cr) => cr[fk] === row[ref]) : [];
      } else {
        const fk = rf.relationFromFields?.[0];
        const ref = rf.relationToFields?.[0] || 'id';
        out[k] = fk
          ? (store[rf.type] || []).find((tr) => tr[ref] === row[fk]) || null
          : null;
      }
    }
    return out;
  };

  const deleteRowWithConstraints = (
    modelName: string,
    targetRow: Record<string, any>,
    activeStack: Set<Record<string, any>>
  ) => {
    if (activeStack.has(targetRow)) return;
    const currentRows = store[modelName] || [];
    if (!currentRows.includes(targetRow)) return;
    activeStack.add(targetRow);

    const rels = incomingRels.get(modelName) || [];
    for (const rel of rels) {
      const childRows = [...(store[rel.fromModel] || [])].filter((cr) =>
        rel.fkFields.every((fk, idx) => {
          const val = cr[fk];
          return val !== null && val !== undefined && val === targetRow[rel.refFields[idx]];
        })
      );
      if (childRows.length === 0) continue;

      if (rel.onDelete === 'Cascade') {
        for (const child of childRows) {
          deleteRowWithConstraints(rel.fromModel, child, activeStack);
        }
      } else if (rel.onDelete === 'SetNull') {
        for (const child of childRows) {
          for (const fk of rel.fkFields) {
            child[fk] = null;
          }
        }
      } else {
        // Strict Restrict check
        const surviving = childRows.filter((c) => !activeStack.has(c));
        if (surviving.length > 0) {
          throw new Error(
            `P2003 Foreign key constraint failed on ${rel.fromModel}.${rel.fkFields.join(',')} -> ${modelName} (${surviving.length} row(s) still reference ${targetRow.id ?? JSON.stringify(targetRow)})`
          );
        }
      }
    }

    const idx = store[modelName].indexOf(targetRow);
    if (idx !== -1) {
      store[modelName].splice(idx, 1);
    }
  };

  const cloneStore = (src: Record<string, Array<Record<string, any>>>) => {
    const out: Record<string, Array<Record<string, any>>> = {};
    for (const [k, rows] of Object.entries(src)) {
      out[k] = rows.map((r) => ({ ...r }));
    }
    return out;
  };

  const buildDelegate = (modelName: string) => ({
    findUnique: jest.fn(async (args: any) => {
      validateWhere(modelName, args?.where);
      if (args?.include) validateIncludeOrSelect(modelName, args.include, false);
      if (args?.select) validateIncludeOrSelect(modelName, args.select, true);
      const found = (store[modelName] || []).find((r) => matchesWhere(modelName, r, args?.where));
      if (!found) return null;
      return applyInclude(modelName, found, args?.include);
    }),
    findMany: jest.fn(async (args: any = {}) => {
      if (args?.where) validateWhere(modelName, args.where);
      if (args?.include) validateIncludeOrSelect(modelName, args.include, false);
      if (args?.select) validateIncludeOrSelect(modelName, args.select, true);
      return (store[modelName] || [])
        .filter((r) => matchesWhere(modelName, r, args?.where))
        .map((r) => applyInclude(modelName, r, args?.include));
    }),
    create: jest.fn(async (args: any) => {
      validateData(modelName, args?.data);
      const row = { id: `${modelName.toLowerCase()}_${store[modelName].length + 1}`, ...args.data };
      store[modelName].push(row);
      return { ...row };
    }),
    update: jest.fn(async (args: any) => {
      validateWhere(modelName, args?.where);
      validateData(modelName, args?.data);
      const found = (store[modelName] || []).find((r) => matchesWhere(modelName, r, args?.where));
      if (!found) throw new Error(`P2025 Record to update not found in ${modelName}`);
      Object.assign(found, args.data);
      return { ...found };
    }),
    updateMany: jest.fn(async (args: any = {}) => {
      if (args?.where) validateWhere(modelName, args.where);
      validateData(modelName, args?.data);
      let count = 0;
      for (const r of store[modelName] || []) {
        if (matchesWhere(modelName, r, args?.where)) {
          Object.assign(r, args.data);
          count++;
        }
      }
      return { count };
    }),
    delete: jest.fn(async (args: any) => {
      validateWhere(modelName, args?.where);
      const found = (store[modelName] || []).find((r) => matchesWhere(modelName, r, args?.where));
      if (!found) throw new Error(`P2025 Record to delete does not exist in ${modelName}`);
      const snapshot = { ...found };
      deleteRowWithConstraints(modelName, found, new Set());
      return snapshot;
    }),
    deleteMany: jest.fn(async (args: any = {}) => {
      if (args?.where) validateWhere(modelName, args.where);
      const matched = (store[modelName] || []).filter((r) =>
        matchesWhere(modelName, r, args?.where)
      );
      const stack = new Set<Record<string, any>>();
      for (const row of matched) {
        deleteRowWithConstraints(modelName, row, stack);
      }
      return { count: matched.length };
    }),
  });

  const prismaMock: Record<string, any> = {};
  for (const m of models) {
    const delegateName = m.name[0].toLowerCase() + m.name.slice(1);
    prismaMock[delegateName] = buildDelegate(m.name);
  }

  prismaMock.$transaction = jest.fn(async (fn: (tx: any) => Promise<any>) => {
    const snapshot = cloneStore(store);
    try {
      return await fn(prismaMock);
    } catch (err) {
      // Real transactional rollback on failure
      store = snapshot;
      throw err;
    }
  });

  return {
    prismaMock,
    resetStore,
    seed(modelName: string, row: Record<string, any>) {
      getModel(modelName);
      store[modelName].push({ ...row });
    },
    getRows(modelName: string) {
      getModel(modelName);
      return store[modelName];
    },
  };
}

const mockEngine = createDmmfRelationalPrismaMock();

jest.mock('../../../../src/config/prisma', () => ({
  prisma: mockEngine.prismaMock,
}));

jest.mock('../../../../src/common/middleware/auth', () => {
  const actual = jest.requireActual('../../../../src/common/middleware/auth') as Record<string, any>;
  return {
    ...actual,
    markSessionsRevokedInCache: jest.fn(async () => undefined),
    invalidateActorCache: jest.fn(async () => undefined),
  };
});

jest.mock('../../../../src/common/utils/tenantCache', () => ({
  invalidateTenantCache: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/common/utils/publicCache', () => ({
  invalidateAllPublicDiscoveryCaches: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/modules/integrations/outbox.service', () => ({
  recordGamingCenterChangeEvent: jest.fn(async () => ({ id: 'outbox_1' })),
}));

import { PlatformAdminStation } from '../../../../src/modules/platform-admin/platform-admin.station';
import {
  invalidateActorCache,
  markSessionsRevokedInCache,
} from '../../../../src/common/middleware/auth';
import { invalidateTenantCache } from '../../../../src/common/utils/tenantCache';
import { invalidateAllPublicDiscoveryCaches } from '../../../../src/common/utils/publicCache';
import { recordGamingCenterChangeEvent } from '../../../../src/modules/integrations/outbox.service';

function seedFullCenter(centerId: string, slug: string, city: string, suffix: string) {
  const managerId = `usr_mgr_${suffix}`;
  const staffId = `usr_staff_${suffix}`;
  const stationId = `st_${suffix}`;
  const custAccId = `ca_${suffix}`;
  const custProfId = `cp_${suffix}`;
  const resId = `res_${suffix}`;
  const grpId = `grp_${suffix}`;
  const holdId = `hold_${suffix}`;
  const payId = `pay_${suffix}`;
  const refundId = `ref_${suffix}`;
  const earningId = `earn_${suffix}`;
  const withdrawId = `wd_${suffix}`;
  const mediaId = `med_${suffix}`;
  const catId = `cat_${suffix}`;
  const tagId = `tag_${suffix}`;
  const seriesId = `ser_${suffix}`;
  const authorId = `auth_${suffix}`;
  const postId = `post_${suffix}`;
  const pageId = `page_${suffix}`;
  const menuId = `menu_${suffix}`;
  const campId = `camp_${suffix}`;
  const discId = `disc_${suffix}`;
  const ticketId = `tkt_${suffix}`;
  const wlEntryId = `wle_${suffix}`;
  const slCampId = `slc_${suffix}`;
  const slId = `sl_${suffix}`;
  const extraCtrlId = `ec_${suffix}`;
  const holdItemId = `hi_${suffix}`;
  const commentParentId = `cmt_p_${suffix}`;
  const menuItemParentId = `mi_p_${suffix}`;

  mockEngine.seed('GamingCenter', {
    id: centerId,
    name: `Center ${suffix}`,
    slug,
    isActive: true,
    managerId,
  });
  mockEngine.seed('User', {
    id: managerId,
    gamingCenterId: centerId,
    role: 'MANAGER',
    fullName: `Manager ${suffix}`,
    phone: `091200000${suffix}`,
    isActive: true,
  });
  mockEngine.seed('User', {
    id: staffId,
    gamingCenterId: centerId,
    role: 'STAFF',
    fullName: `Staff ${suffix}`,
    phone: `091200001${suffix}`,
    isActive: true,
  });
  mockEngine.seed('Session', {
    id: `sess_mgr_${suffix}`,
    actorId: managerId,
    actorType: 'USER',
    revokedAt: null,
  });
  mockEngine.seed('Session', {
    id: `sess_staff_${suffix}`,
    actorId: staffId,
    actorType: 'USER',
    revokedAt: null,
  });

  mockEngine.seed('Address', {
    id: `addr_${suffix}`,
    gamingCenterId: centerId,
    city,
    isPrimary: true,
  });
  mockEngine.seed('SocialLink', { id: `soc_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('Settings', { id: `set_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('SiteSettings', { id: `sset_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('CommissionPolicy', { id: `cpol_${suffix}`, gamingCenterId: centerId });

  mockEngine.seed('GameStation', { id: stationId, gamingCenterId: centerId, name: 'PC-1' });
  mockEngine.seed('GameStationGame', { id: `gsg_${suffix}`, stationId, gameCatalogId: 'gc_cat_1' });
  mockEngine.seed('StaffStationSkill', { id: `sss_${suffix}`, userId: staffId, stationId });
  mockEngine.seed('StationExtraController', {
    id: extraCtrlId,
    gamingCenterId: centerId,
    stationId,
  });
  mockEngine.seed('StationMaintenance', {
    id: `sm_${suffix}`,
    gamingCenterId: centerId,
    stationId,
  });
  mockEngine.seed('StaffShift', { id: `sh_${suffix}`, gamingCenterId: centerId, userId: staffId });

  mockEngine.seed('CustomerAccount', { id: custAccId, phone: `091300000${suffix}` });
  mockEngine.seed('CustomerProfile', {
    id: custProfId,
    gamingCenterId: centerId,
    customerAccountId: custAccId,
  });

  mockEngine.seed('DiscountCampaign', {
    id: campId,
    gamingCenterId: centerId,
    createdByUserId: managerId,
  });
  mockEngine.seed('Discount', {
    id: discId,
    gamingCenterId: centerId,
    createdByUserId: managerId,
  });

  mockEngine.seed('GroupBooking', {
    id: grpId,
    gamingCenterId: centerId,
    customerProfileId: custProfId,
    customerAccountId: custAccId,
    createdByUserId: managerId,
    canceledByUserId: staffId,
  });
  mockEngine.seed('BookingHold', {
    id: holdId,
    gamingCenterId: centerId,
    customerProfileId: custProfId,
  });
  mockEngine.seed('BookingHoldItem', { id: holdItemId, bookingHoldId: holdId, stationId });
  mockEngine.seed('BookingHoldExtraController', {
    id: `bhec_${suffix}`,
    bookingHoldItemId: holdItemId,
    extraControllerId: extraCtrlId,
  });

  mockEngine.seed('Reservation', {
    id: resId,
    gamingCenterId: centerId,
    customerProfileId: custProfId,
    customerAccountId: custAccId,
    stationId,
    staffId,
    createdByUserId: managerId,
    canceledByUserId: staffId,
    discountId: discId,
    campaignId: campId,
    groupBookingId: grpId,
  });
  mockEngine.seed('GroupBookingItem', {
    id: `gbi_${suffix}`,
    groupBookingId: grpId,
    stationId,
    reservationId: resId,
  });
  mockEngine.seed('ReservationExtraController', {
    id: `rec_${suffix}`,
    reservationId: resId,
    extraControllerId: extraCtrlId,
  });
  mockEngine.seed('ReservationTimeProposal', {
    id: `rtp_${suffix}`,
    reservationId: resId,
    createdByUserId: managerId,
  });
  mockEngine.seed('ReservationHistory', { id: `rh_${suffix}`, reservationId: resId });
  mockEngine.seed('GamingSession', {
    id: `gsess_${suffix}`,
    reservationId: resId,
    stationId,
  });

  mockEngine.seed('Payment', {
    id: payId,
    gamingCenterId: centerId,
    reservationId: resId,
    groupBookingId: grpId,
    bookingHoldId: holdId,
  });
  mockEngine.seed('Refund', {
    id: refundId,
    gamingCenterId: centerId,
    paymentId: payId,
  });
  mockEngine.seed('LedgerEntry', {
    id: `le_${suffix}`,
    gamingCenterId: centerId,
    paymentId: payId,
    refundId,
  });
  mockEngine.seed('ReconciliationRecord', {
    id: `rr_${suffix}`,
    gamingCenterId: centerId,
    paymentId: payId,
  });
  mockEngine.seed('Earning', {
    id: earningId,
    gamingCenterId: centerId,
    reservationId: resId,
  });
  mockEngine.seed('EarningPayment', { id: `ep_${suffix}`, earningId });
  mockEngine.seed('GamingCenterWithdrawalRequest', {
    id: withdrawId,
    gamingCenterId: centerId,
    requestedByUserId: managerId,
  });
  mockEngine.seed('GamingCenterWalletTransaction', {
    id: `gcwt_${suffix}`,
    gamingCenterId: centerId,
    reservationId: resId,
    withdrawalRequestId: withdrawId,
    earningId,
  });
  mockEngine.seed('WalletTransaction', {
    id: `wt_${suffix}`,
    customerAccountId: custAccId,
    reservationId: resId,
    paymentId: payId,
    amount: -50000,
  });
  mockEngine.seed('Rating', {
    id: `rat_${suffix}`,
    gamingCenterId: centerId,
    stationId,
    reservationId: resId,
    repliedById: managerId,
  });
  mockEngine.seed('DiscountUsage', {
    id: `du_${suffix}`,
    reservationId: resId,
    bookingHoldId: holdId,
    discountId: discId,
    campaignId: campId,
  });
  mockEngine.seed('Tournament', { id: `trn_${suffix}`, gamingCenterId: centerId });

  mockEngine.seed('Ticket', {
    id: ticketId,
    gamingCenterId: centerId,
    userId: managerId,
    assignedToUserId: staffId,
  });
  mockEngine.seed('TicketMessage', { id: `tmsg_${suffix}`, ticketId });

  mockEngine.seed('Media', { id: mediaId, gamingCenterId: centerId, uploadedById: managerId });
  mockEngine.seed('AuthorProfile', { id: authorId, userId: managerId, avatarId: mediaId });
  mockEngine.seed('Category', { id: catId, gamingCenterId: centerId, parentId: null });
  mockEngine.seed('Category', { id: `cat_child_${suffix}`, gamingCenterId: centerId, parentId: catId });
  mockEngine.seed('Tag', { id: tagId, gamingCenterId: centerId });
  mockEngine.seed('Series', { id: seriesId, gamingCenterId: centerId });
  mockEngine.seed('Post', {
    id: postId,
    gamingCenterId: centerId,
    authorId,
    categoryId: catId,
    seriesId,
    coverMediaId: mediaId,
    ogImageId: mediaId,
  });
  mockEngine.seed('PostTag', { postId, tagId });
  mockEngine.seed('PostMedia', { id: `pm_${suffix}`, postId, mediaId });
  mockEngine.seed('Revision', { id: `rev_${suffix}`, postId, editorId: managerId });
  mockEngine.seed('Comment', {
    id: commentParentId,
    gamingCenterId: centerId,
    postId,
    userId: managerId,
    parentId: null,
  });
  mockEngine.seed('Comment', {
    id: `cmt_c_${suffix}`,
    gamingCenterId: centerId,
    postId,
    userId: staffId,
    parentId: commentParentId,
  });
  mockEngine.seed('Reaction', { id: `rx_${suffix}`, gamingCenterId: centerId, userId: managerId });
  mockEngine.seed('ReactionAggregate', { id: `rxa_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('Page', { id: pageId, gamingCenterId: centerId, parentId: null });
  mockEngine.seed('Page', { id: `page_c_${suffix}`, gamingCenterId: centerId, parentId: pageId });
  mockEngine.seed('PageSection', { id: `ps_${suffix}`, pageId });
  mockEngine.seed('PageSlugHistory', { id: `psh_${suffix}`, pageId });
  mockEngine.seed('PageMedia', { id: `pgm_${suffix}`, pageId, mediaId });
  mockEngine.seed('Menu', { id: menuId, gamingCenterId: centerId });
  mockEngine.seed('MenuItem', { id: menuItemParentId, menuId, parentId: null });
  mockEngine.seed('MenuItem', { id: `mi_c_${suffix}`, menuId, parentId: menuItemParentId });

  mockEngine.seed('WaitlistEntry', {
    id: wlEntryId,
    gamingCenterId: centerId,
    stationId,
    customerProfileId: custProfId,
  });
  mockEngine.seed('WaitlistOffer', {
    id: `wlo_${suffix}`,
    gamingCenterId: centerId,
    stationId,
    waitlistEntryId: wlEntryId,
    reservationId: resId,
  });
  mockEngine.seed('GamingCenterVerification', { id: `ver_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('GamingCenterSchedule', { id: `sch_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('GamingCenterClosure', { id: `cls_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('GamingCenterGame', { id: `gcg_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('GamingCenterExpense', { id: `exp_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('GamingCenterSlugHistory', { id: `gcsh_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('ShortLinkCampaign', {
    id: slCampId,
    gamingCenterId: centerId,
    createdByUserId: managerId,
  });
  mockEngine.seed('ShortLink', {
    id: slId,
    gamingCenterId: centerId,
    campaignId: slCampId,
    ownerUserId: managerId,
    createdByUserId: managerId,
  });
  mockEngine.seed('ShortLinkClick', { id: `slck_${suffix}`, shortLinkId: slId, gamingCenterId: centerId });
  mockEngine.seed('ShortLinkChangeLog', { id: `slcl_${suffix}`, shortLinkId: slId, actorUserId: managerId });
  mockEngine.seed('ShortLinkDailyStat', { id: `slds_${suffix}`, shortLinkId: slId });
  mockEngine.seed('AdvertisementRequest', {
    id: `ad_${suffix}`,
    gamingCenterId: centerId,
    ownerId: managerId,
    mediaId,
    shortLinkId: slId,
  });
  mockEngine.seed('GameCenterOnboarding', { id: `onb_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AuditLog', {
    id: `al_${suffix}`,
    gamingCenterId: centerId,
    userId: managerId,
    action: 'OLD_CENTER_ACTION',
    entity: 'GamingCenter',
    entityId: centerId,
  });

  // Non-FK Analytics & Notification tables
  mockEngine.seed('GamingCenterAnalytics', { gamingCenterId: centerId, date: new Date('2026-01-01') });
  mockEngine.seed('StaffAnalytics', { gamingCenterId: centerId, staffId, date: new Date('2026-01-01') });
  mockEngine.seed('StationAnalytics', { gamingCenterId: centerId, stationId, date: new Date('2026-01-01') });
  mockEngine.seed('NotificationLog', { id: `nl_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AnalyticsCustomer', { id: `ac_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AnalyticsStation', { id: `ast_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AnalyticsReservation', { id: `ar_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AnalyticsGamingSession', { id: `ags_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AnalyticsPayment', { id: `ap_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AnalyticsLedgerEntry', { id: `ale_${suffix}`, gamingCenterId: centerId });
  mockEngine.seed('AnalyticsRefund', { id: `aref_${suffix}`, gamingCenterId: centerId });
}

describe('PlatformAdminStation.hardDeleteGamingCenter (Prisma DMMF & FK Engine)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine.resetStore();
  });

  it('hard-deletes a fully populated GamingCenter across all 112 schema models without FK violations while isolating other tenants and preserving customer/audit/global records', async () => {
    seedFullCenter('gc_target', 'tabriz-arena', 'تبریز', '1');
    seedFullCenter('gc_other', 'tehran-arena', 'تهران', '2');

    // Global records (gamingCenterId = null) that still reference gc_target's users
    mockEngine.seed('Ticket', {
      id: 'tkt_global_1',
      gamingCenterId: null,
      userId: 'usr_mgr_1',
      assignedToUserId: 'usr_staff_1',
    });
    mockEngine.seed('DiscountCampaign', {
      id: 'camp_global_1',
      gamingCenterId: null,
      createdByUserId: 'usr_mgr_1',
    });

    const result = await PlatformAdminStation.hardDeleteGamingCenter(
      'gc_target',
      { id: 'pa_super_1' },
      { ip: '127.0.0.1', userAgent: 'jest-dmmf' }
    );

    expect(result).toEqual({
      message: 'Gaming center permanently deleted.',
      deleted: true,
      id: 'gc_target',
    });

    // 1. Target center and all its dependent operational/CMS/station/user/analytics rows are deleted
    expect(mockEngine.getRows('GamingCenter').map((r) => r.id)).toEqual(['gc_other']);
    expect(mockEngine.getRows('User').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('GameStation').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('Reservation').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('GamingSession').map((r) => r.id)).toEqual(['gsess_2']);
    expect(mockEngine.getRows('Payment').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('Refund').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('LedgerEntry').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('ReconciliationRecord').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('Earning').every((r) => r.gamingCenterId === 'gc_other')).toBe(true);
    expect(mockEngine.getRows('GamingCenterAnalytics').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('StaffAnalytics').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('StationAnalytics').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('NotificationLog').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('AnalyticsCustomer').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('AnalyticsStation').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('AnalyticsReservation').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('AnalyticsGamingSession').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('AnalyticsPayment').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('AnalyticsLedgerEntry').map((r) => r.gamingCenterId)).toEqual(['gc_other']);
    expect(mockEngine.getRows('AnalyticsRefund').map((r) => r.gamingCenterId)).toEqual(['gc_other']);

    // 2. Customer WalletTransaction ledger is preserved and detached cleanly
    const wt1 = mockEngine.getRows('WalletTransaction').find((r) => r.id === 'wt_1');
    expect(wt1).toBeDefined();
    expect(wt1!.reservationId).toBeNull();
    expect(wt1!.paymentId).toBeNull();
    expect(wt1!.amount).toBe(-50000);
    const wt2 = mockEngine.getRows('WalletTransaction').find((r) => r.id === 'wt_2');
    expect(wt2!.reservationId).toBe('res_2');
    expect(wt2!.paymentId).toBe('pay_2');

    // 3. AuditLogs preserved & new hard-delete AuditLog created with gamingCenterId: null
    const oldAudit = mockEngine.getRows('AuditLog').find((r) => r.id === 'al_1');
    expect(oldAudit).toBeDefined();
    expect(oldAudit!.gamingCenterId).toBeNull();
    expect(oldAudit!.userId).toBeNull();
    const deleteAudit = mockEngine
      .getRows('AuditLog')
      .find((r) => r.action === 'PLATFORM_ADMIN_GAMING_CENTER_HARD_DELETE');
    expect(deleteAudit).toBeDefined();
    expect(deleteAudit!.gamingCenterId).toBeNull();
    expect(deleteAudit!.platformAdminId).toBe('pa_super_1');
    expect(deleteAudit!.entityId).toBe('gc_target');

    // 4. Global Ticket, global DiscountCampaign, and GameCenterOnboarding preserved & detached
    const globalTicket = mockEngine.getRows('Ticket').find((r) => r.id === 'tkt_global_1');
    expect(globalTicket).toBeDefined();
    expect(globalTicket!.userId).toBeNull();
    expect(globalTicket!.assignedToUserId).toBeNull();

    const globalCampaign = mockEngine
      .getRows('DiscountCampaign')
      .find((r) => r.id === 'camp_global_1');
    expect(globalCampaign).toBeDefined();
    expect(globalCampaign!.createdByUserId).toBeNull();

    const onb1 = mockEngine.getRows('GameCenterOnboarding').find((r) => r.id === 'onb_1');
    expect(onb1).toBeDefined();
    expect(onb1!.gamingCenterId).toBeNull();

    // 5. Other tenant gc_other is completely untouched
    expect(mockEngine.getRows('Address').find((r) => r.id === 'addr_2')).toBeDefined();
    expect(mockEngine.getRows('AuditLog').find((r) => r.id === 'al_2')!.gamingCenterId).toBe(
      'gc_other'
    );

    // 6. Sessions revoked in DB & Redis caches invalidated for deleted center & users
    expect(mockEngine.getRows('Session').find((r) => r.id === 'sess_mgr_1')!.revokedAt).toBeInstanceOf(
      Date
    );
    expect(mockEngine.getRows('Session').find((r) => r.id === 'sess_staff_1')!.revokedAt).toBeInstanceOf(
      Date
    );
    expect(mockEngine.getRows('Session').find((r) => r.id === 'sess_mgr_2')!.revokedAt).toBeNull();
    expect(markSessionsRevokedInCache).toHaveBeenCalledWith(
      expect.arrayContaining(['sess_mgr_1', 'sess_staff_1'])
    );
    expect(invalidateActorCache).toHaveBeenCalledWith('usr_mgr_1', 'USER');
    expect(invalidateActorCache).toHaveBeenCalledWith('usr_staff_1', 'USER');

    // 7. Public/Blog caches & outbox change event include city for SEO/ISR invalidation
    expect(invalidateTenantCache).toHaveBeenCalledWith('gc_target', 'tabriz-arena');
    expect(invalidateAllPublicDiscoveryCaches).toHaveBeenCalledTimes(1);
    expect(recordGamingCenterChangeEvent).toHaveBeenCalledWith({
      gamingCenterId: 'gc_target',
      gamingCenterSlug: 'tabriz-arena',
      city: 'تبریز',
      eventType: 'GAMING_CENTER_STATUS_CHANGED',
      changedFields: ['isActive', 'deleted'],
    });
  });

  it('hard-deletes an empty GamingCenter cleanly with city: null and without calling user/session cache invalidation', async () => {
    mockEngine.seed('GamingCenter', {
      id: 'gc_empty',
      name: 'Empty Center',
      slug: 'empty-center',
      isActive: false,
      managerId: null,
    });

    const result = await PlatformAdminStation.hardDeleteGamingCenter('gc_empty', {
      id: 'pa_super_1',
    });

    expect(result).toEqual({
      message: 'Gaming center permanently deleted.',
      deleted: true,
      id: 'gc_empty',
    });
    expect(mockEngine.getRows('GamingCenter')).toHaveLength(0);
    expect(markSessionsRevokedInCache).not.toHaveBeenCalled();
    expect(invalidateActorCache).not.toHaveBeenCalled();
    expect(recordGamingCenterChangeEvent).toHaveBeenCalledWith({
      gamingCenterId: 'gc_empty',
      gamingCenterSlug: 'empty-center',
      city: null,
      eventType: 'GAMING_CENTER_STATUS_CHANGED',
      changedFields: ['isActive', 'deleted'],
    });
  });

  it('throws 404 when target GamingCenter does not exist and skips transaction', async () => {
    await expect(
      PlatformAdminStation.hardDeleteGamingCenter('non_existent_gc', { id: 'pa_super_1' })
    ).rejects.toMatchObject({
      statusCode: 404,
      message: 'GamingCenter not found',
    });
    expect(mockEngine.prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('rolls back cleanly and skips post-commit cache/outbox/audit side effects if $transaction fails', async () => {
    mockEngine.seed('GamingCenter', {
      id: 'gc_fail',
      name: 'Fail Center',
      slug: 'fail-center',
      isActive: true,
      managerId: 'usr_fail_mgr',
    });
    mockEngine.seed('User', {
      id: 'usr_fail_mgr',
      gamingCenterId: 'gc_fail',
      role: 'MANAGER',
    });
    mockEngine.seed('Session', {
      id: 'sess_fail_1',
      actorId: 'usr_fail_mgr',
      actorType: 'USER',
      revokedAt: null,
    });

    (mockEngine.prismaMock.gamingCenter.delete as jest.Mock).mockRejectedValueOnce(
      new Error('Simulated DB failure') as never
    );

    await expect(
      PlatformAdminStation.hardDeleteGamingCenter('gc_fail', { id: 'pa_super_1' })
    ).rejects.toThrow('Simulated DB failure');

    // Rolled back in store
    expect(mockEngine.getRows('GamingCenter')).toHaveLength(1);
    expect(mockEngine.getRows('User')).toHaveLength(1);
    expect(mockEngine.getRows('Session')[0].revokedAt).toBeNull();

    // No side effects fired
    expect(markSessionsRevokedInCache).not.toHaveBeenCalled();
    expect(invalidateActorCache).not.toHaveBeenCalled();
    expect(invalidateTenantCache).not.toHaveBeenCalled();
    expect(invalidateAllPublicDiscoveryCaches).not.toHaveBeenCalled();
    expect(recordGamingCenterChangeEvent).not.toHaveBeenCalled();
    expect(mockEngine.getRows('AuditLog')).toHaveLength(0);
  });
});
