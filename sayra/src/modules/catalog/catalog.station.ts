import * as CatalogRepo from './catalog.repo';
import {
  CreateDeviceCategoryInput,
  UpdateDeviceCategoryInput,
  ListDeviceCategoryQuery,
  CreateDeviceTypeInput,
  UpdateDeviceTypeInput,
  ListDeviceTypeQuery,
  CreateDeviceCatalogInput,
  UpdateDeviceCatalogInput,
  ListDeviceCatalogQuery,
  CreateGameCatalogInput,
  UpdateGameCatalogInput,
  ListGameCatalogQuery,
  GameAliasInput,
  MergeGamesInput,
} from './catalog.validator';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';

// ==========================================
// Device Category Station Logic (Dynamic Categories)
// ==========================================

export async function createDeviceCategory(data: CreateDeviceCategoryInput) {
  return CatalogRepo.createDeviceCategory(data);
}

export async function getDeviceCategoryById(id: string) {
  const category = await CatalogRepo.findDeviceCategoryById(id);
  if (!category) {
    throw new AppError('Device category not found', httpStatus.NOT_FOUND);
  }
  return category;
}

export async function getDeviceCategories(query: ListDeviceCategoryQuery) {
  return CatalogRepo.findDeviceCategories(query);
}

export async function updateDeviceCategory(id: string, data: UpdateDeviceCategoryInput) {
  await getDeviceCategoryById(id);
  return CatalogRepo.updateDeviceCategory(id, data);
}

export async function deleteDeviceCategory(id: string) {
  await getDeviceCategoryById(id);
  return CatalogRepo.deleteDeviceCategory(id);
}

// ==========================================
// Device Type Station Logic (Dynamic Device Types)
// ==========================================

export async function createDeviceType(data: CreateDeviceTypeInput) {
  return CatalogRepo.createDeviceType(data);
}

export async function getDeviceTypeById(id: string) {
  const deviceType = await CatalogRepo.findDeviceTypeById(id);
  if (!deviceType) {
    throw new AppError('Device type not found', httpStatus.NOT_FOUND);
  }
  return deviceType;
}

export async function getDeviceTypes(query: ListDeviceTypeQuery) {
  return CatalogRepo.findDeviceTypes(query);
}

export async function updateDeviceType(id: string, data: UpdateDeviceTypeInput) {
  await getDeviceTypeById(id);
  return CatalogRepo.updateDeviceType(id, data);
}

export async function deleteDeviceType(id: string) {
  await getDeviceTypeById(id);
  return CatalogRepo.deleteDeviceType(id);
}

// ==========================================
// Device Catalog Station Logic
// ==========================================

export async function createDevice(data: CreateDeviceCatalogInput) {
  return CatalogRepo.createDevice(data);
}

export async function getDeviceById(id: string) {
  const device = await CatalogRepo.findDeviceById(id);
  if (!device) {
    throw new AppError('Device catalog item not found', httpStatus.NOT_FOUND);
  }
  return device;
}

export async function getDevices(query: ListDeviceCatalogQuery) {
  return CatalogRepo.findDevices(query);
}

export async function updateDevice(id: string, data: UpdateDeviceCatalogInput) {
  await getDeviceById(id);
  return CatalogRepo.updateDevice(id, data);
}

export async function deleteDevice(id: string) {
  await getDeviceById(id);
  return CatalogRepo.deleteDevice(id);
}

// ==========================================
// Game Catalog Station Logic
// ==========================================

export async function createGame(data: CreateGameCatalogInput) {
  return CatalogRepo.createGame(data);
}

export async function getGameById(id: string) {
  const game = await CatalogRepo.findGameById(id);
  if (!game) {
    throw new AppError('Game catalog item not found', httpStatus.NOT_FOUND);
  }
  return game;
}

export async function getGames(query: ListGameCatalogQuery) {
  return CatalogRepo.findGames(query);
}

export async function updateGame(id: string, data: UpdateGameCatalogInput) {
  await getGameById(id);
  return CatalogRepo.updateGame(id, data);
}

export async function replaceGameAliases(id: string, aliases: GameAliasInput[]) {
  return CatalogRepo.replaceGameAliases(id, aliases);
}

export async function findDuplicateGames() {
  return CatalogRepo.findDuplicateGames();
}

export async function mergeGames(input: MergeGamesInput) {
  return CatalogRepo.mergeGames(
    input.targetGameId,
    input.sourceGameIds,
    input.deactivateSources
  );
}

export async function deleteGame(id: string) {
  await getGameById(id);
  return CatalogRepo.deleteGame(id);
}
