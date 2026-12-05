import MelipayamakApi from 'melipayamak';
import { env } from '../../config/env';
import logger from '../../config/logger';

export interface ReservationSmsDetails {
  customerName?: string;
  stationName?: string;
  gamingCenterName?: string;
  date?: string;
  time?: string;
  statusText?: string;
  statusCondition?: string;
}

export interface MelipayamakSendResult {
  success: boolean;
  recId?: string;
  rawResponse?: unknown;
  mocked?: boolean;
}

// 1. Centralized connection and credentials
const username = env.MELIPAYAMAK_USERNAME;
const password = env.MELIPAYAMAK_PASSWORD;
const fromLine = env.MELIPAYAMAK_FROM;
const otpBodyId = env.MELIPAYAMAK_OTP_BODY_ID;
const reservationBodyId = env.MELIPAYAMAK_RESERVATION_BODY_ID;

const isConfigured = Boolean(username && password);

if (!isConfigured) {
  logger.warn('Melipayamak credentials are not fully configured. SMS will operate in MOCK mode.');
}

const getSmsClient = () => new MelipayamakApi(username || '', password || '').sms('rest', 'async');

const normalizeIranMobile = (phone: string): string => {
  const cleaned = phone.trim().replace(/[\s-]/g, '');
  if (cleaned.startsWith('+98')) return `0${cleaned.slice(3)}`;
  if (cleaned.startsWith('98') && cleaned.length === 12) return `0${cleaned.slice(2)}`;
  return cleaned;
};

const assertMelipayamakSuccess = (method: string, parsed: unknown): void => {
  if (parsed === undefined || parsed === null || parsed === '') {
    throw new Error(`Melipayamak returned an empty response (${method})`);
  }

  if (typeof parsed === 'object') {
    const resObj = parsed as Record<string, unknown>;
    const retStatus = resObj.RetStatus;
    const value = resObj.Value;
    const strRetStatus = resObj.StrRetStatus;

    logger.info({
      msg: 'Melipayamak API response received',
      method,
      retStatus,
      value,
      strRetStatus,
      rawResponse: parsed,
    });

    if (retStatus !== undefined && Number(retStatus) !== 1) {
      throw new Error(
        `Melipayamak API error (${method}): ${String(strRetStatus || 'Failed')} (RetStatus=${String(retStatus)}, Value=${String(value ?? '')})`
      );
    }
    if (value !== undefined && Number.isFinite(Number(value)) && Number(value) <= 0) {
      throw new Error(
        `Melipayamak API error (${method}): ${String(strRetStatus || 'Invalid Value')} (RetStatus=${String(retStatus ?? '')}, Value=${String(value)})`
      );
    }
    return;
  }

  logger.info({
    msg: 'Melipayamak API response received',
    method,
    rawResponse: parsed,
  });

  if (
    (typeof parsed === 'string' || typeof parsed === 'number') &&
    Number.isFinite(Number(parsed)) &&
    Number(parsed) <= 0
  ) {
    throw new Error(`Melipayamak API error (${method}): Value=${String(parsed)}`);
  }
};

async function callMelipayamak(
  method: 'BaseServiceNumber' | 'SendSMS',
  operation: () => Promise<unknown>
): Promise<unknown> {
  const response = await MelipayamakStation.executeWithTimeout(operation);
  assertMelipayamakSuccess(method, response);
  return response;
}

const parseRecId = (response: unknown): string | undefined => {
  if (!response) return undefined;
  if (typeof response === 'string' || typeof response === 'number') {
    return String(response);
  }
  if (typeof response === 'object' && response !== null) {
    const resObj = response as Record<string, unknown>;
    if (resObj.Value !== undefined) return String(resObj.Value);
    if (resObj.recId !== undefined) return String(resObj.recId);
    if (resObj.id !== undefined) return String(resObj.id);
  }
  return undefined;
};

export const MelipayamakStation = {
  isConfigured(): boolean {
    return isConfigured;
  },

  /**
   * Helper to execute Melipayamak promise with timeout and standard error management
   */
  async executeWithTimeout<T>(operation: () => Promise<T>, timeoutMs = 7000): Promise<T> {
    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error(`Melipayamak request timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
    });
    try {
      return await Promise.race([operation(), timeoutPromise]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  },

  /**
   * Type 1: OTP SMS
   * Uses native HTTPS REST POST to SendSMS/BaseServiceNumber
   */
  async sendOtpSms(to: string, otpCode: string): Promise<MelipayamakSendResult> {
    const bodyId = otpBodyId;

    if (!this.isConfigured() || !bodyId) {
      logger.info({
        msg: '[MELIPAYAMAK MOCK] OTP SMS dispatch',
        to,
        bodyId: bodyId || 'NOT_CONFIGURED',
        otpCode: '[PROTECTED]',
      });
      return { success: true, mocked: true, recId: 'mock-melipayamak-otp' };
    }

    try {
      const targetPhone = normalizeIranMobile(to);
      const response = await callMelipayamak('BaseServiceNumber', () =>
        getSmsClient().sendByBaseNumber(String(otpCode), targetPhone, bodyId)
      );
      const recId = parseRecId(response);

      logger.info({
        msg: 'Melipayamak OTP SMS dispatched successfully',
        to,
        recId,
      });

      return {
        success: true,
        recId,
        rawResponse: response,
      };
    } catch (error) {
      // Ensure credentials and sensitive information are never leaked in error logs
      logger.error({
        msg: 'Failed to send OTP SMS via Melipayamak',
        to,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  },

  /**
   * Type 2: Reservation Status SMS
   * Uses native HTTPS REST POST to SendSMS/BaseServiceNumber with formatted parameters
   */
  async sendReservationStatusSms(
    to: string,
    details: ReservationSmsDetails,
    customBodyId?: number
  ): Promise<MelipayamakSendResult> {
    const bodyId = customBodyId || reservationBodyId;

    const statusText = details.statusText || 'در انتظار تایید';
    const customerName = details.customerName || 'مشتری گرامی';
    const centerName = details.gamingCenterName || 'مجموعه بازی';
    const date = details.date || '';
    const time = details.time || '';
    const station = details.stationName || '';

    const patternText = [customerName, statusText, centerName, date, time, station]
      .filter(Boolean)
      .join(';');

    if (!this.isConfigured() || !bodyId) {
      logger.info({
        msg: '[MELIPAYAMAK MOCK] Reservation status SMS dispatch',
        to,
        bodyId: bodyId || 'NOT_CONFIGURED',
        status: statusText,
      });
      return { success: true, mocked: true, recId: 'mock-melipayamak-res' };
    }

    try {
      const targetPhone = normalizeIranMobile(to);
      const response = await callMelipayamak('BaseServiceNumber', () =>
        getSmsClient().sendByBaseNumber(patternText, targetPhone, bodyId)
      );
      const recId = parseRecId(response);

      logger.info({
        msg: 'Melipayamak Reservation Status SMS dispatched successfully',
        to,
        recId,
        status: statusText,
      });

      return {
        success: true,
        recId,
        rawResponse: response,
      };
    } catch (error) {
      logger.error({
        msg: 'Failed to send Reservation Status SMS via Melipayamak',
        to,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  },

  /**
   * Type 3: Support Ticket Reply SMS
   * Uses native HTTPS REST POST to SendSMS/SendSMS with MELIPAYAMAK_FROM
   */
  async sendTicketReplySms(to: string, ticketCode: string): Promise<MelipayamakSendResult> {
    const from = fromLine;
    const messageText = `کاربر گرامی، تیکت شماره ${ticketCode} شما توسط پشتیبانی پاسخ داده شد. برای مشاهده پاسخ به پنل کاربری خود در سایت مراجعه کنید.`;

    if (!this.isConfigured() || !from) {
      logger.info({
        msg: '[MELIPAYAMAK MOCK] Support ticket reply SMS dispatch',
        to,
        from: from || 'NOT_CONFIGURED',
        ticketCode,
      });
      return { success: true, mocked: true, recId: 'mock-melipayamak-ticket' };
    }

    try {
      const targetPhone = normalizeIranMobile(to);
      const response = await callMelipayamak('SendSMS', () =>
        getSmsClient().send(targetPhone, from, messageText, false)
      );
      const recId = parseRecId(response);

      logger.info({
        msg: 'Melipayamak Support Ticket Reply SMS dispatched successfully',
        to,
        ticketCode,
        recId,
      });

      return {
        success: true,
        recId,
        rawResponse: response,
      };
    } catch (error) {
      logger.error({
        msg: 'Failed to send Support Ticket Reply SMS via Melipayamak',
        to,
        ticketCode,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  },

  /**
   * Type 4: Direct Text SMS
   * Uses native HTTPS REST POST to SendSMS/SendSMS with MELIPAYAMAK_FROM
   */
  async sendDirectSms(to: string, messageText: string): Promise<MelipayamakSendResult> {
    const from = fromLine;

    if (!this.isConfigured() || !from) {
      logger.info({
        msg: '[MELIPAYAMAK MOCK] Direct SMS dispatch',
        to,
        from: from || 'NOT_CONFIGURED',
        messageText,
      });
      return { success: true, mocked: true, recId: 'mock-melipayamak-direct' };
    }

    try {
      const targetPhone = normalizeIranMobile(to);
      const response = await callMelipayamak('SendSMS', () =>
        getSmsClient().send(targetPhone, from, messageText, false)
      );
      const recId = parseRecId(response);

      logger.info({
        msg: 'Melipayamak Direct SMS dispatched successfully',
        to,
        recId,
      });

      return {
        success: true,
        recId,
        rawResponse: response,
      };
    } catch (error) {
      logger.error({
        msg: 'Failed to send Direct SMS via Melipayamak',
        to,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  },
};
