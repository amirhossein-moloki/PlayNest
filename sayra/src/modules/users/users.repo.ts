import { prisma } from '../../config/prisma';
import { CreateUserInput, UpdateUserInput, ListUsersQuery } from './users.validators';
import { Prisma } from '@prisma/client';
import { getPaginationParams, formatPaginatedResult } from '../../common/utils/pagination';
import { getPhoneSearchVariants, getPhoneVariants } from '../../common/utils/phone';
import { buildPersianArabicSearchVariants } from '../../common/utils/searchText';

export const omitPasswordHash = <T>(record: T): T => {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }
  const obj = record as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, 'passwordHash')) {
    return record;
  }
  const { passwordHash: _passwordHash, ...safeRecord } = obj;
  return safeRecord as T;
};

export const createUser = async (gamingCenterId: string, data: CreateUserInput) => {
  const createInput: Prisma.UserUncheckedCreateInput = {
    gamingCenterId,
    ...(data as any), // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const created = await prisma.user.create({
    data: createInput as any, // eslint-disable-line @typescript-eslint/no-explicit-any
  });
  return omitPasswordHash(created);
};

export const softDeleteUser = async (gamingCenterId: string, userId: string) => {
  return prisma.user.updateMany({
    where: {
      id: userId,
      gamingCenterId,
    },
    data: {
      isActive: false,
    },
  });
};

export const listUsersByGamingCenter = async (gamingCenterId: string, query: ListUsersQuery) => {
  const { page, limit, search, isActive, sortBy, sortOrder, role, isPublic, stationId } = query;
  const { skip, take } = getPaginationParams(page, limit);

  const where: Prisma.UserWhereInput = {
    gamingCenterId,
    isActive: isActive !== undefined ? isActive : true,
  };

  if (search) {
    const variants = buildPersianArabicSearchVariants(search);
    const phoneVariants = getPhoneSearchVariants(search);
    where.OR = variants.flatMap((v) => [
      { fullName: { contains: v, mode: 'insensitive' as const } },
      { phone: { contains: v, mode: 'insensitive' as const } },
    ]);
    for (const v of phoneVariants) {
      where.OR.push({ phone: { contains: v } });
    }
  }

  if (role) {
    where.role = role;
  }

  if (isPublic !== undefined) {
    where.isPublic = isPublic;
  }

  if (stationId) {
    where.stationSkills = {
      some: {
        stationId,
      },
    };
  }

  const [data, total] = await Promise.all([
    prisma.user.findMany({
      where,
      skip,
      take,
      orderBy: sortBy ? { [sortBy]: sortOrder } : { createdAt: 'asc' },
    }),
    prisma.user.count({ where }),
  ]);

  return formatPaginatedResult(data.map(omitPasswordHash), total, page, limit);
};

export const findUserById = async (gamingCenterId: string, userId: string) => {
  const user = await prisma.user.findFirst({
    where: {
      id: userId,
      gamingCenterId,
    },
  });
  return user ? omitPasswordHash(user) : null;
};

export const updateUser = async (
  gamingCenterId: string,
  userId: string,
  data: UpdateUserInput
) => {
  return prisma.user.updateMany({
    where: {
      id: userId,
      gamingCenterId,
    },
    data,
  });
};

export const findGamingCenterManager = async (gamingCenterId: string) => {
  return prisma.gamingCenter.findUnique({
    where: { id: gamingCenterId },
    select: { managerId: true },
  });
};

export const findActiveManagerInCenter = async (gamingCenterId: string, excludeUserId?: string) => {
  return prisma.user.findFirst({
    where: {
      gamingCenterId,
      role: 'MANAGER',
      isActive: true,
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
    },
  });
};

export const findUserByPhoneInCenter = async (gamingCenterId: string, phone: string) => {
  return prisma.user.findFirst({
    where: {
      gamingCenterId,
      phone: { in: getPhoneVariants(phone) },
    },
  });
};

export const findManagerByPhone = async (phone: string) => {
  const variants = getPhoneVariants(phone);

  return prisma.user.findFirst({
    where: {
      phone: { in: variants },
      role: 'MANAGER',
      isActive: true,
    },
    include: {
      managedGamingCenter: true,
    },
  });
};

export const findOtherCenterManagedByUser = async (userId: string, gamingCenterId: string) => {
  return prisma.gamingCenter.findFirst({
    where: {
      managerId: userId,
      id: { not: gamingCenterId },
    },
  });
};

export const setGamingCenterManager = async (gamingCenterId: string, managerId: string | null) => {
  return prisma.gamingCenter.update({
    where: { id: gamingCenterId },
    data: { managerId },
  });
};

export const clearGamingCenterManager = async (gamingCenterId: string, managerId: string) => {
  return prisma.gamingCenter.updateMany({
    where: { id: gamingCenterId, managerId },
    data: { managerId: null },
  });
};
