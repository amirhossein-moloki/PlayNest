import { TicketStatus, TicketSenderType, TicketPriority, TicketCategory, UserRole, SessionActorType, NotificationType } from '@prisma/client';
import * as ticketRepo from './tickets.repo';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';
import { auditService } from '../audit/audit.station';
import { NotificationStation } from '../notifications/notifications.station';
import logger from '../../config/logger';

export const createTicket = async (data: {
  customerAccountId?: string;
  userId?: string;
  gamingCenterId?: string;
  subject: string;
  priority: TicketPriority;
  category: TicketCategory;
  message: string;
}, context: { ip?: string; userAgent?: string }) => {
  const ticket = await ticketRepo.createTicket(data);

  await auditService.recordLog({
    gamingCenterId: data.gamingCenterId,
    userId: data.userId,
    customerId: data.customerAccountId,
    actorType: data.userId ? SessionActorType.USER : SessionActorType.CUSTOMER,
    action: 'TICKET_CREATE',
    entity: 'Ticket',
    entityId: ticket.id,
    newData: ticket,
    ipAddress: context.ip,
    userAgent: context.userAgent,
  });

  // Non-blocking notification dispatch: Customer via SMS, Managers via In-App
  (async () => {
    try {
      const recipientPhone = (ticket as any).customerAccount?.phone || (ticket as any).user?.phone;
      if (recipientPhone) {
        await NotificationStation.notifyCustomerTicket({
          phone: recipientPhone,
          type: NotificationType.TICKET_CREATED,
          ticketId: ticket.id,
          ticketCode: ticket.id,
          templateKey: 'TICKET_CREATED',
          templateParams: {
            ticketCode: ticket.id,
            subject: ticket.subject,
          },
          gamingCenterId: data.gamingCenterId,
          userId: data.userId,
        });
      }
      await NotificationStation.notifyManagers({
        type: NotificationType.NEW_TICKET_CREATED,
        templateKey: 'NEW_TICKET_CREATED',
        templateParams: {
          ticketCode: ticket.id,
          subject: ticket.subject,
        },
        gamingCenterId: data.gamingCenterId,
        excludeUserId: data.userId,
        entityType: 'Ticket',
        entityId: ticket.id,
      });
    } catch (err) {
      logger.warn({ msg: 'Non-blocking notification dispatch failed on ticket creation', error: err });
    }
  })();

  return ticket;
};

export const addMessage = async (
  ticketId: string,
  senderId: string,
  senderType: TicketSenderType,
  text: string,
  attachment?: string,
  actor?: { id: string; role?: UserRole; actorType: string },
  context?: { ip?: string; userAgent?: string }
) => {
  const ticket = await ticketRepo.findTicketById(ticketId);
  if (!ticket) {
    throw new AppError('Ticket not found', httpStatus.NOT_FOUND);
  }

  if (ticket.status === TicketStatus.CLOSED) {
    throw new AppError('Cannot add message to a closed ticket', httpStatus.BAD_REQUEST);
  }

  // Permission check: if sender is customer or manager creator, they must own the ticket
  if (senderType === TicketSenderType.USER) {
    const isOwner =
      (ticket.customerAccountId && ticket.customerAccountId === senderId) ||
      (ticket.userId && ticket.userId === senderId);
    if (!isOwner) {
      throw new AppError('Unauthorized to reply to this ticket', httpStatus.FORBIDDEN);
    }
  }


  const message = await ticketRepo.createMessage({
    ticketId,
    senderId,
    senderType,
    text,
    attachment,
  });

  // Workflow logic
  let newStatus: TicketStatus = ticket.status;
  if (senderType === TicketSenderType.SUPPORT) {
    newStatus = TicketStatus.ANSWERED;
  } else if (senderType === TicketSenderType.USER && ticket.status === TicketStatus.ANSWERED) {
    newStatus = TicketStatus.PENDING;
  }

  if (newStatus !== ticket.status) {
    await ticketRepo.updateTicket(ticketId, { status: newStatus });
  }

  await auditService.recordLog({
    gamingCenterId: ticket.gamingCenterId ?? undefined,
    userId: senderType === TicketSenderType.SUPPORT || (actor?.actorType === 'USER' && ticket.userId === senderId) ? senderId : undefined,
    customerId: actor?.actorType === 'CUSTOMER' ? senderId : (ticket.customerAccountId ?? undefined),
    actorType: actor?.actorType === 'CUSTOMER' ? SessionActorType.CUSTOMER : SessionActorType.USER,
    action: 'TICKET_MESSAGE_ADD',
    entity: 'Ticket',
    entityId: ticketId,
    newData: message,
    ipAddress: context?.ip,
    userAgent: context?.userAgent,
  });

  // When support replies to a ticket, dispatch SMS notification to ticket creator asynchronously
  if (senderType === TicketSenderType.SUPPORT) {
    const recipientPhone = (ticket as any).customerAccount?.phone || (ticket as any).user?.phone;
    const customerAccountId = (ticket as any).customerAccountId || (ticket as any).customerAccount?.id;
    if (recipientPhone) {
      NotificationStation.notifyCustomerTicket({
        phone: recipientPhone,
        type: NotificationType.TICKET_REPLIED,
        ticketId: ticket.id,
        ticketCode: ticket.id,
        templateKey: 'TICKET_REPLIED',
        templateParams: {
          ticketCode: ticket.id,
        },
        gamingCenterId: ticket.gamingCenterId ?? undefined,
        userId: customerAccountId,
      }).catch((err) => {
        logger.error({
          msg: 'Non-blocking SMS dispatch failed on support reply to ticket',
          ticketId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  return message;
};

export const assignTicket = async (
  ticketId: string,
  userId: string,
  actor: { id: string; role?: UserRole },
  context?: { ip?: string; userAgent?: string }
) => {
  const ticket = await ticketRepo.findTicketById(ticketId);
  if (!ticket) {
    throw new AppError('Ticket not found', httpStatus.NOT_FOUND);
  }

  // Logic: only ADMIN or already assigned SUPPORT can reassign?
  // Requirement: "Support agents can access assigned tickets".
  // Let's allow ADMIN and potentially any SUPPORT to assign if they have permission.

  const updatedTicket = await ticketRepo.updateTicket(ticketId, {
    assignedTo: { connect: { id: userId } },
  });

  await auditService.recordLog({
    userId: actor.id,
    actorType: SessionActorType.USER,
    action: 'TICKET_ASSIGN',
    entity: 'Ticket',
    entityId: ticketId,
    oldData: { assignedToUserId: ticket.assignedToUserId },
    newData: { assignedToUserId: userId },
    ipAddress: context?.ip,
    userAgent: context?.userAgent,
  });

  return updatedTicket;
};

export const updateTicketStatus = async (
  ticketId: string,
  status: TicketStatus,
  actor: { id: string; role?: UserRole },
  context?: { ip?: string; userAgent?: string }
) => {
  const ticket = await ticketRepo.findTicketById(ticketId);
  if (!ticket) {
    throw new AppError('Ticket not found', httpStatus.NOT_FOUND);
  }

  const updateData: any /* eslint-disable-line @typescript-eslint/no-explicit-any */ = { status };
  if (status === TicketStatus.CLOSED) {
    updateData.closedAt = new Date();
  } else {
    updateData.closedAt = null;
  }

  const updatedTicket = await ticketRepo.updateTicket(ticketId, updateData);

  if (status === TicketStatus.CLOSED) {
    const recipientPhone = (ticket as any).customerAccount?.phone || (ticket as any).user?.phone;
    const customerAccountId = (ticket as any).customerAccountId || (ticket as any).customerAccount?.id;
    if (recipientPhone) {
      NotificationStation.notifyCustomerTicket({
        phone: recipientPhone,
        type: NotificationType.TICKET_CLOSED,
        ticketId: ticket.id,
        ticketCode: ticket.id,
        templateKey: 'TICKET_CLOSED',
        templateParams: {
          ticketCode: ticket.id,
        },
        gamingCenterId: ticket.gamingCenterId ?? undefined,
        userId: customerAccountId,
      }).catch((err) => {
        logger.error({
          msg: 'Non-blocking SMS dispatch failed on ticket close',
          ticketId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  await auditService.recordLog({
    userId: actor.id,
    actorType: SessionActorType.USER,
    action: 'TICKET_STATUS_UPDATE',
    entity: 'Ticket',
    entityId: ticketId,
    oldData: { status: ticket.status },
    newData: { status },
    ipAddress: context?.ip,
    userAgent: context?.userAgent,
  });

  return updatedTicket;
};

export const getTicketDetails = async (ticketId: string, actor: { id: string; role?: UserRole; actorType: string }) => {
  const ticket = await ticketRepo.findTicketById(ticketId);
  if (!ticket) {
    throw new AppError('Ticket not found', httpStatus.NOT_FOUND);
  }

  // Authorization check
  if (actor.actorType === 'CUSTOMER') {
    if (ticket.customerAccountId !== actor.id) {
      throw new AppError('Access denied', httpStatus.FORBIDDEN);
    }
  } else if (actor.actorType !== 'PLATFORM_ADMIN') {
    // Tenant users (including any legacy UserRole.ADMIN) can only view tickets they created
    const isOwner = ticket.userId === actor.id;
    if (!isOwner) {
      throw new AppError('Access denied', httpStatus.FORBIDDEN);
    }
  }

  return ticket;
};

export const getTicketsList = async (filters: ticketRepo.ListTicketsFilters, options: ticketRepo.ListTicketsOptions) => {
  return ticketRepo.listTickets(filters, options);
};
