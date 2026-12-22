import { prisma } from '../config/prisma';
import { Prisma } from '@prisma/client';
import crypto from 'crypto';
import { roomTypeService } from './roomType.service';
import { cmService } from './cm.service';
import { logger } from '../config/logger';
import { buildNightlyUpdates } from '../utils/inventory.util';
import { AppError } from '../utils/AppError';

const BOOKING_ID_HEX_LEN = 12; // 48 random bits (UUID's first 12 hex chars, no fixed version nibble in range)
const MAX_BOOKING_ID_ATTEMPTS = 5;

function generateBookingId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, BOOKING_ID_HEX_LEN).toUpperCase();
}

// Locks the given RoomTypes' rows for the rest of the transaction so a concurrent
// transaction touching the same roomCode blocks until this one commits, instead of
// both reading the same stale `rooms` array and one write clobbering the other.
// Sorting roomCodes before locking keeps lock-acquisition order consistent across
// callers (checkIn/checkOut/editBookingRooms), which avoids deadlocks between two
// transactions that lock overlapping room types in different orders.
async function lockRoomsForUpdate(
  tx: Prisma.TransactionClient,
  roomCodes: string[]
): Promise<Record<string, any[]>> {
  if (roomCodes.length === 0) return {};
  const sorted = [...roomCodes].sort();
  const rows = await tx.$queryRaw<Array<{ roomCode: string; rooms: any }>>`
    SELECT "roomCode", "rooms" FROM "RoomType"
    WHERE "roomCode" = ANY(${sorted})
    ORDER BY "roomCode" ASC
    FOR UPDATE`;
  return Object.fromEntries(rows.map(r => [r.roomCode, Array.isArray(r.rooms) ? r.rooms : []]));
}

// Applies `delta` rooms to every night in the range, based on each night's own live count.
async function adjustCmInventory(
  startDate: string,
  endDate: string,
  delta: Record<string, number>,
  caps?: Record<string, number>
) {
  const inventory = await cmService.fetchInventory(startDate, endDate);
  const updates = buildNightlyUpdates(inventory?.updates, startDate, endDate, delta, caps);
  if (updates.length === 0) throw new Error('Channel manager returned no inventory for these dates');
  await cmService.pushInventory(updates);
}

// Room counts as a negative delta: rooms going off sale.
const taken = (counts: Record<string, number>) =>
  Object.fromEntries(Object.entries(counts).map(([code, n]) => [code, -n]));

export class BookingService {

  async createBooking(data: any) {
    let baseAmount = 0;

    const checkInDate = new Date(data.checkIn);
    const checkOutDate = new Date(data.checkOut);
    const checkOutMinusOne = new Date(checkOutDate.getTime() - 24 * 60 * 60 * 1000);
    const endDateStr = checkOutMinusOne.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    const nights = Math.max(1, Math.round((checkOutDate.getTime() - checkInDate.getTime()) / (1000 * 60 * 60 * 24)));

    // Fetch dynamic availability to validate
    const availability = await roomTypeService.getAvailability(data.checkIn, endDateStr);

    // Fetch unique room types once to avoid N+1 queries
    const uniqueRoomCodes = [...new Set(data.rooms.map((r: any) => r.roomCode))] as string[];
    const roomTypes = await prisma.roomType.findMany({
      where: { roomCode: { in: uniqueRoomCodes } }
    });
    const roomTypeMap = Object.fromEntries(roomTypes.map(rt => [rt.roomCode, rt]));

    const dateStrings: string[] = [];
    for (let i = 0; i < nights; i++) {
      const d = new Date(checkInDate.getTime() + i * 24 * 60 * 60 * 1000);
      dateStrings.push(d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));
    }
    
    const webhookRooms: any[] = [];

    // First pass: Calculate amounts, validate room availability
    const requestedCounts: Record<string, number> = {};
    for (const room of data.rooms) {
      const roomType = roomTypeMap[room.roomCode];
      if (!roomType) throw new Error(`RoomType ${room.roomCode} not found`);

      let roomDailyPrice = 0;
      if (room.price !== undefined && room.price !== null && Number(room.price) >= 0) {
        roomDailyPrice = Number(room.price);
      } else if (roomType.rateplanCodes) {
        const ratePlans = roomType.rateplanCodes as any[];
        const plan = ratePlans.find(rp => rp.code === room.rateplanCode);
        if (plan) roomDailyPrice = Number(plan.price);
      }

      baseAmount += roomDailyPrice * nights;
      requestedCounts[room.roomCode] = (requestedCounts[room.roomCode] || 0) + 1;

      webhookRooms.push({
        roomCode: room.roomCode,
        rateplanCode: room.rateplanCode,
        guestName: data.guestName,
        occupancy: {
          adults: room.adults || 1,
          children: room.children || 0
        },
        prices: dateStrings.map(d => ({
          date: d,
          sellRate: roomDailyPrice
        }))
      });
    }

    if (data.baseAmount !== undefined && Number(data.baseAmount) > 0) {
      baseAmount = Number(data.baseAmount);
    }

    for (const roomCode of Object.keys(requestedCounts)) {
      const avail = availability[roomCode];
      if (avail === undefined || requestedCounts[roomCode] > avail) {
        throw new Error(`Not enough rooms available for ${roomCode}`);
      }
    }

    const taxAmount = Number((baseAmount * 0.05).toFixed(2));
    const totalAmount = Number((baseAmount + taxAmount).toFixed(2));

    const webhookPayload = {
      action: "book",
      channel: "Sunrise Resorts",
      rooms: webhookRooms
    };

    // Second pass: Create Booking and nested BookingRooms.
    // bookingId collides at random (48 bits, not zero); on that one-in-a-
    // trillion event, regenerate and retry rather than fail the guest's booking.
    let booking;
    for (let attempt = 1; ; attempt++) {
      try {
        booking = await prisma.userRoomBooking.create({
          data: {
            bookingId: generateBookingId(),
            guestName: data.guestName,
            guestEmail: data.guestEmail,
            guestPhone: data.guestPhone,
            checkIn: checkInDate,
            checkOut: checkOutDate,
            specialRequests: data.specialRequests,
            source: data.source,
            channel: 'Sunrise Resorts',
            paymentStatus: 'PENDING',
            payAtHotel: true,
            status: 'RESERVED' as any,
            totalAmount: totalAmount,
            taxAmount: taxAmount,
            bookedOn: new Date(),
            rooms: data.rooms,
            webhookPayload: webhookPayload
          }
        });
        break;
      } catch (err: any) {
        if (err.code === 'P2002' && attempt < MAX_BOOKING_ID_ATTEMPTS) continue;
        throw err;
      }
    }

    // Synchronously push updated inventory to Aiosell to prevent double booking race condition
    try {
      await adjustCmInventory(data.checkIn, endDateStr, taken(requestedCounts));
      logger.info({ bookingId: booking.id }, 'Channel manager inventory updated for booking');
    } catch (err) {
      logger.error({ err, bookingId: booking.id }, 'Failed to push inventory to channel manager during booking creation');
      // AppError so staff see this text; a generic error invites a retry and a duplicate booking.
      throw new AppError(`Booking created locally, but channel manager sync failed: ${(err as any)?.message || 'Unknown error'}`, 502);
    }

    return booking;
  }

  async searchBookings(query: {
    phone?: string;
    status?: 'ALL' | 'RESERVED' | 'CHECKED_IN' | 'CHECKED_OUT' | 'CANCELLED';
    date?: string;
    page: number;
    limit: number;
  }) {
    const { phone, status, date, page, limit } = query;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (phone?.trim()) {
      const trimmed = phone.trim();
      where.OR = [
        { guestPhone: { contains: trimmed, mode: 'insensitive' } },
        { guestName: { contains: trimmed, mode: 'insensitive' } }
      ];
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (date) {
      const startDate = new Date(date);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);

      where.checkIn = {
        gte: startDate,
        lte: endDate,
      };
    }

    let orderBy: Prisma.UserRoomBookingOrderByWithRelationInput = { createdAt: 'desc' };
    if (status === 'RESERVED') {
      orderBy = { checkIn: 'asc' };
    } else if (status === 'CHECKED_IN') {
      orderBy = { checkOut: 'asc' };
    }

    const [total, data] = await prisma.$transaction([
      prisma.userRoomBooking.count({ where }),
      prisma.userRoomBooking.findMany({
        where,
        orderBy,
        skip,
        take: limit,
      })
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      }
    };
  }

  async getBookingById(id: number) {
    const booking = await prisma.userRoomBooking.findUnique({
      where: { id }
    });
    if (!booking) throw new Error('Booking not found');
    return booking;
  }

  async checkInBooking(id: number, assignments: { roomCode: string, roomNumber: string }[]) {
    return prisma.$transaction(async (tx) => {
      const booking = await tx.userRoomBooking.findUnique({
        where: { id }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'RESERVED') throw new Error(`Booking status is ${booking.status}. Only RESERVED bookings can be checked in.`);

      // Validate assignments
      const uniqueRoomCodes = [...new Set(assignments.map(a => a.roomCode))] as string[];
      const roomUpdates = await lockRoomsForUpdate(tx, uniqueRoomCodes);

      for (const assignment of assignments) {
        if (!roomUpdates[assignment.roomCode]) {
          throw new Error(`RoomType ${assignment.roomCode} not found`);
        }

        const physicalRooms = roomUpdates[assignment.roomCode];
        const roomIndex = physicalRooms.findIndex(r => r.roomNumber === assignment.roomNumber);

        if (roomIndex === -1) {
          throw new Error(`Physical room ${assignment.roomNumber} does not exist in type ${assignment.roomCode}`);
        }

        if (physicalRooms[roomIndex].status !== 'no status') {
          throw new Error(`Room ${assignment.roomNumber} is currently occupied or unavailable (status: ${physicalRooms[roomIndex].status})`);
        }

        physicalRooms[roomIndex].status = 'checked in';
        physicalRooms[roomIndex].userRoomBookingId = booking.id;
      }

      // Update the booking JSON
      const bookingRooms = (booking.rooms as any[]) || [];
      const updatedBookingRooms = bookingRooms.map(br => {
        // Find if this room needs an assignment
        if (!br.roomNumber) {
          const assignmentIndex = assignments.findIndex(a => a.roomCode === br.roomCode);
          if (assignmentIndex !== -1) {
            const assignment = assignments[assignmentIndex];
            assignments.splice(assignmentIndex, 1); // consume the assignment
            return { ...br, roomNumber: assignment.roomNumber };
          }
        }
        return br;
      });

      // Commit changes
      for (const [roomCode, updatedRooms] of Object.entries(roomUpdates)) {
        await tx.roomType.update({
          where: { roomCode },
          data: { rooms: updatedRooms }
        });
      }

      const updatedBooking = await tx.userRoomBooking.update({
        where: { id },
        data: {
          status: 'CHECKED_IN',
          rooms: updatedBookingRooms
        }
      });

      return updatedBooking;
    });
  }

  async checkOutBooking(
    id: number, 
    roomDiscountAmount: number = 0, 
    foodDiscountAmount: number = 0,
    paymentMode?: 'CASH' | 'CARD' | 'UPI'
  ) {
    const physicalTotals: Record<string, number> = {};

    const updatedBooking = await prisma.$transaction(async (tx) => {
      const booking = await tx.userRoomBooking.findUnique({
        where: { id }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'CHECKED_IN') throw new Error(`Booking status is ${booking.status}. Only CHECKED_IN bookings can be checked out.`);

      // Smartly find which RoomTypes this booking is associated with
      const bookingRooms = (booking.rooms as any[]) || [];
      const roomCodes = Array.from(new Set(bookingRooms.map(r => r.roomCode).filter(Boolean))) as string[];
      const roomUpdates = await lockRoomsForUpdate(tx, roomCodes);

      for (const [roomCode, physicalRooms] of Object.entries(roomUpdates)) {
        physicalTotals[roomCode] = physicalRooms.length;
        let updated = false;

        for (const room of physicalRooms) {
          if (room.userRoomBookingId === id) {
            room.status = 'no status';
            room.userRoomBookingId = null;
            updated = true;
          }
        }

        if (updated) {
          await tx.roomType.update({
            where: { roomCode },
            data: { rooms: physicalRooms }
          });
        }
      }

      const finalPaymentMode = paymentMode || booking.paymentMode || 'CASH';

      const updated = await tx.userRoomBooking.update({
        where: { id },
        data: {
          status: 'CHECKED_OUT',
          paymentStatus: 'PAID',
          paymentMode: finalPaymentMode as any,
          roomDiscountAmount,
          foodDiscountAmount
        }
      });

      return updated;
    });

    try {
      await this.releaseEarlyCheckoutInventory(updatedBooking, physicalTotals);
    } catch (err) {
      logger.error({ err, bookingId: id }, 'Failed to release early checkout inventory in channel manager');
    }

    return updatedBooking;
  }

  async updatePaymentStatus(id: number, paymentStatus: 'PENDING' | 'PAID', paymentMode: 'CASH' | 'CARD' | 'UPI') {
    const booking = await prisma.userRoomBooking.findUnique({
      where: { id }
    });
    if (!booking) throw new Error('Booking not found');

    const updated = await prisma.userRoomBooking.update({
      where: { id },
      data: {
        paymentStatus,
        paymentMode
      }
    });

    return updated;
  }

  private async releaseEarlyCheckoutInventory(
    booking: any,
    physicalTotals: Record<string, number>
  ) {
    // Format dates to IST explicitly
    const toYMD_IST = (d: Date) => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(d);

      const year = parts.find(p => p.type === 'year')?.value;
      const month = parts.find(p => p.type === 'month')?.value;
      const day = parts.find(p => p.type === 'day')?.value;

      return `${year}-${month}-${day}`;
    };

    const today = new Date();
    const checkOut = new Date(booking.checkOut);

    const startDateStr = toYMD_IST(today);
    const checkOutDateStr = toYMD_IST(checkOut);

    // Not an early checkout -> no future nights freed.
    if (startDateStr >= checkOutDateStr) return;

    // Count how many rooms of each type this booking frees.
    const freedCounts: Record<string, number> = {};
    for (const r of (booking.rooms as any[]) || []) {
      if (r.roomCode) freedCounts[r.roomCode] = (freedCounts[r.roomCode] || 0) + 1;
    }
    if (Object.keys(freedCounts).length === 0) return;

    // Checked in ahead of the booked date: nights before checkIn were never taken, so don't free them.
    const checkInDateStr = toYMD_IST(new Date(booking.checkIn));
    const startDate = startDateStr > checkInDateStr ? startDateStr : checkInDateStr;
    // End date is one day before checkout (checkout date itself is not a night stayed)
    const checkOutMinusOne = new Date(checkOut.getTime() - 24 * 60 * 60 * 1000);
    const endDate = toYMD_IST(checkOutMinusOne);

    await adjustCmInventory(startDate, endDate, freedCounts, physicalTotals);
  }

  async cancelBooking(id: number) {
    const physicalTotals: Record<string, number> = {};

    const updatedBooking = await prisma.$transaction(async (tx) => {
      const booking = await tx.userRoomBooking.findUnique({
        where: { id }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'RESERVED') throw new Error(`Booking status is ${booking.status}. Only RESERVED bookings can be cancelled.`);

      // Since the booking was RESERVED, physical rooms are likely not assigned yet.
      // But we still need physicalTotals to cap the inventory push.
      const bookingRooms = (booking.rooms as any[]) || [];
      const roomCodes = Array.from(new Set(bookingRooms.map(r => r.roomCode).filter(Boolean))) as string[];

      const roomTypes = await tx.roomType.findMany({
        where: { roomCode: { in: roomCodes } }
      });

      for (const rt of roomTypes) {
        physicalTotals[rt.roomCode] = Array.isArray(rt.rooms) ? rt.rooms.length : 0;
      }

      const updated = await tx.userRoomBooking.update({
        where: { id },
        data: { status: 'CANCELLED' as any }
      });

      return updated;
    });

    try {
      await this.releaseCancelledInventory(updatedBooking, physicalTotals);
    } catch (err) {
      logger.error({ err, bookingId: id }, 'Failed to release cancelled inventory in channel manager');
    }

    return updatedBooking;
  }

  private async releaseCancelledInventory(
    booking: any,
    physicalTotals: Record<string, number>
  ) {
    const toYMD_IST = (d: Date) => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(d);

      const year = parts.find(p => p.type === 'year')?.value;
      const month = parts.find(p => p.type === 'month')?.value;
      const day = parts.find(p => p.type === 'day')?.value;

      return `${year}-${month}-${day}`;
    };

    const checkIn = new Date(booking.checkIn);
    const checkOut = new Date(booking.checkOut);

    const startDateStr = toYMD_IST(checkIn);
    const checkOutMinusOne = new Date(checkOut.getTime() - 24 * 60 * 60 * 1000);
    const endDateStr = toYMD_IST(checkOutMinusOne);

    if (startDateStr > endDateStr) return; // Edge case (0 night stay)

    const freedCounts: Record<string, number> = {};
    for (const r of (booking.rooms as any[]) || []) {
      if (r.roomCode) freedCounts[r.roomCode] = (freedCounts[r.roomCode] || 0) + 1;
    }
    if (Object.keys(freedCounts).length === 0) return;

    await adjustCmInventory(startDateStr, endDateStr, freedCounts, physicalTotals);
  }

  async editBookingRooms(id: number, assignments: { roomCode: string, roomNumber: string }[]) {
    return prisma.$transaction(async (tx) => {
      const booking = await tx.userRoomBooking.findUnique({
        where: { id }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'CHECKED_IN') throw new Error(`Booking status is ${booking.status}. Only CHECKED_IN bookings can be edited.`);

      const bookingRooms = (booking.rooms as any[]) || [];

      // Fetch all required room types (old and new) in one query
      const oldRoomCodes = Array.from(new Set(bookingRooms.map(r => r.roomCode).filter(Boolean))) as string[];
      const newRoomCodes = Array.from(new Set(assignments.map(a => a.roomCode))) as string[];
      const allRoomCodes = Array.from(new Set([...oldRoomCodes, ...newRoomCodes]));

      const roomUpdates = await lockRoomsForUpdate(tx, allRoomCodes);

      // Step 1: Free up all currently assigned physical rooms
      for (const roomCode of oldRoomCodes) {
        if (roomUpdates[roomCode]) {
          for (const room of roomUpdates[roomCode]) {
            if (room.userRoomBookingId === id) {
              room.status = 'no status';
              room.userRoomBookingId = null;
            }
          }
        }
      }

      // Step 2: Validate and assign the new physical rooms
      for (const assignment of assignments) {
        if (!roomUpdates[assignment.roomCode]) {
          throw new Error(`RoomType ${assignment.roomCode} not found`);
        }

        const physicalRooms = roomUpdates[assignment.roomCode];
        const roomIndex = physicalRooms.findIndex(r => r.roomNumber === assignment.roomNumber);

        if (roomIndex === -1) {
          throw new Error(`Physical room ${assignment.roomNumber} does not exist in type ${assignment.roomCode}`);
        }

        if (physicalRooms[roomIndex].status !== 'no status') {
          throw new Error(`Room ${assignment.roomNumber} is currently occupied or unavailable (status: ${physicalRooms[roomIndex].status})`);
        }

        physicalRooms[roomIndex].status = 'checked in';
        physicalRooms[roomIndex].userRoomBookingId = id;
      }

      // Step 3: Update the booking JSON
      // We will map over the existing bookingRooms and update the roomNumbers in order.
      const updatedBookingRooms = bookingRooms.map(br => {
        const assignmentIndex = assignments.findIndex(a => a.roomCode === br.roomCode);
        if (assignmentIndex !== -1) {
          const assignment = assignments[assignmentIndex];
          assignments.splice(assignmentIndex, 1); // consume the assignment so duplicates are handled
          return { ...br, roomNumber: assignment.roomNumber };
        }
        return br;
      });

      // Step 4: Commit changes
      for (const [roomCode, updatedRooms] of Object.entries(roomUpdates)) {
        await tx.roomType.update({
          where: { roomCode },
          data: { rooms: updatedRooms }
        });
      }

      const updatedBooking = await tx.userRoomBooking.update({
        where: { id },
        data: {
          rooms: updatedBookingRooms
        }
      });

      return updatedBooking;
    });
  }
  async extendCheckoutDate(id: number, newCheckOut: string) {
    const { updatedBooking, startDateStr, endDateStr, requestedCounts } = await prisma.$transaction(async (tx) => {
      const booking = await tx.userRoomBooking.findUnique({
        where: { id }
      });

      if (!booking) throw new Error('Booking not found');
      if (booking.status !== 'CHECKED_IN') throw new Error(`Booking status is ${booking.status}. Only CHECKED_IN bookings can be extended.`);

      const oldCheckOutDate = new Date(booking.checkOut);
      const newCheckOutDateObj = new Date(newCheckOut);
      
      // Zero out times for date comparison
      const oldDate = new Date(oldCheckOutDate);
      oldDate.setHours(0, 0, 0, 0);
      const newDate = new Date(newCheckOutDateObj);
      newDate.setHours(0, 0, 0, 0);

      if (newDate <= oldDate) {
        throw new Error('New checkout date must be greater than the current checkout date.');
      }

      // We need inventory from old checkout date up to new checkout date - 1 day
      // Example: old checkout 24th, new checkout 26th. Needs inventory for 24th and 25th.
      const toYMD_IST = (d: Date) => {
        return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      };

      const startDateStr = toYMD_IST(oldDate);
      const newCheckOutMinusOne = new Date(newDate.getTime() - 24 * 60 * 60 * 1000);
      const endDateStr = toYMD_IST(newCheckOutMinusOne);

      // Calculate room counts required
      const requestedCounts: Record<string, number> = {};
      const bookingRooms = (booking.rooms as any[]) || [];
      for (const room of bookingRooms) {
        if (room.roomCode) {
          requestedCounts[room.roomCode] = (requestedCounts[room.roomCode] || 0) + 1;
        }
      }

      // Check availability using roomTypeService
      const availability = await roomTypeService.getAvailability(startDateStr, endDateStr);
      for (const roomCode of Object.keys(requestedCounts)) {
        const avail = availability[roomCode];
        if (avail === undefined || requestedCounts[roomCode] > avail) {
          throw new Error(`Not enough rooms available for ${roomCode} on extended dates`);
        }
      }

      // Calculate new total amount based on extra nights and rateplans
      const extraNights = Math.round((newDate.getTime() - oldDate.getTime()) / (1000 * 60 * 60 * 24));
      
      const uniqueRoomCodes = Object.keys(requestedCounts);
      const roomTypes = await tx.roomType.findMany({
        where: { roomCode: { in: uniqueRoomCodes } }
      });
      const roomTypeMap = Object.fromEntries(roomTypes.map(rt => [rt.roomCode, rt]));

      let extraBaseAmount = 0;
      for (const room of bookingRooms) {
        if (room.price !== undefined && room.price !== null && Number(room.price) >= 0) {
          extraBaseAmount += Number(room.price) * extraNights;
        } else {
          const roomType = roomTypeMap[room.roomCode];
          if (roomType && roomType.rateplanCodes) {
            const ratePlans = roomType.rateplanCodes as any[];
            const plan = ratePlans.find(rp => rp.code === room.rateplanCode);
            if (plan) {
              extraBaseAmount += Number(plan.price) * extraNights;
            }
          }
        }
      }

      const extraTaxAmount = Number((extraBaseAmount * 0.05).toFixed(2));
      const extraTotalAmount = Number((extraBaseAmount + extraTaxAmount).toFixed(2));

      // Update webhookPayload with extended room prices
      let updatedWebhookPayload: any = booking.webhookPayload 
        ? JSON.parse(JSON.stringify(booking.webhookPayload)) 
        : { action: 'book', channel: booking.channel || 'Sunrise Resorts', rooms: [] };

      if (!Array.isArray(updatedWebhookPayload.rooms)) {
        updatedWebhookPayload.rooms = [];
      }

      bookingRooms.forEach((room: any, rIdx: number) => {
        let webhookRoom = updatedWebhookPayload.rooms[rIdx];
        if (!webhookRoom) {
          webhookRoom = {
            roomCode: room.roomCode || 'Standard',
            rateplanCode: room.rateplanCode || '',
            prices: []
          };
          updatedWebhookPayload.rooms[rIdx] = webhookRoom;
        }

        if (!Array.isArray(webhookRoom.prices)) {
          webhookRoom.prices = [];
        }

        // Determine daily price for this room
        let roomDailyPrice = 0;
        if (room.price !== undefined && room.price !== null && Number(room.price) > 0) {
          roomDailyPrice = Number(room.price);
        } else {
          const roomType = roomTypeMap[room.roomCode];
          if (roomType && roomType.rateplanCodes) {
            const ratePlans = roomType.rateplanCodes as any[];
            const plan = ratePlans.find((rp: any) => rp.code === room.rateplanCode);
            if (plan && Number(plan.price) > 0) {
              roomDailyPrice = Number(plan.price);
            }
          }
        }

        // Fallback to last existing price in webhookRoom.prices
        if (roomDailyPrice === 0 && webhookRoom.prices.length > 0) {
          roomDailyPrice = Number(webhookRoom.prices[webhookRoom.prices.length - 1].sellRate) || 0;
        }

        // Append the extra night rates
        for (let i = 0; i < extraNights; i++) {
          const nightDate = new Date(oldDate.getTime() + i * 24 * 60 * 60 * 1000);
          const dateStr = toYMD_IST(nightDate);

          const existingPriceIdx = webhookRoom.prices.findIndex((p: any) => p.date === dateStr);
          if (existingPriceIdx >= 0) {
            webhookRoom.prices[existingPriceIdx].sellRate = roomDailyPrice;
          } else {
            webhookRoom.prices.push({
              date: dateStr,
              sellRate: roomDailyPrice
            });
          }
        }
      });

      if (updatedWebhookPayload.checkout) {
        updatedWebhookPayload.checkout = toYMD_IST(newCheckOutDateObj);
      }

      // Update booking
      const updatedBooking = await tx.userRoomBooking.update({
        where: { id },
        data: {
          checkOut: newCheckOutDateObj,
          totalAmount: { increment: extraTotalAmount },
          taxAmount: { increment: extraTaxAmount },
          webhookPayload: updatedWebhookPayload
        }
      });

      return { updatedBooking, startDateStr, endDateStr, requestedCounts };
    });

    // Take the extra nights off sale. After commit, so a rolled-back extension never blocks rooms.
    try {
      await adjustCmInventory(startDateStr, endDateStr, taken(requestedCounts));
      logger.info({ bookingId: id }, 'Channel manager inventory updated for extended stay');
    } catch (err) {
      logger.error({ err, bookingId: id }, 'Failed to push inventory to channel manager during stay extension');
      throw new AppError(`Checkout date extended, but channel manager sync failed: ${(err as any)?.message || 'Unknown error'}`, 502);
    }

    return updatedBooking;
  }

  async updateGuestDetails(id: number, guestName: string, guestPhone: string) {
    const booking = await prisma.userRoomBooking.findUnique({
      where: { id },
    });

    if (!booking) {
      throw new Error(`Booking with ID ${id} not found`);
    }

    if (booking.status !== 'RESERVED' && booking.status !== 'CHECKED_IN') {
      throw new Error(`Cannot edit guest details for ${booking.status.replace('_', ' ').toLowerCase()} bookings. Only Reserved or Checked-in bookings can be edited.`);
    }

    const updated = await prisma.userRoomBooking.update({
      where: { id },
      data: {
        guestName,
        guestPhone,
      },
    });

    return updated;
  }

  async updateRoomDailyPrices(id: number, roomsData: Array<{ roomIndex?: number; roomCode?: string; prices: Array<{ date: string; sellRate: number | string }> }>) {
    const booking = await prisma.userRoomBooking.findUnique({
      where: { id }
    });

    if (!booking) {
      throw new Error(`Booking with ID ${id} not found`);
    }

    if (booking.status !== 'RESERVED' && booking.status !== 'CHECKED_IN') {
      throw new Error(`Cannot edit prices for ${booking.status.replace('_', ' ').toLowerCase()} bookings. Only Reserved or Checked-in bookings can be edited.`);
    }

    if (booking.paymentStatus === 'PAID') {
      throw new Error('Cannot edit prices for an already paid booking');
    }

    // Calculate new base amount from all nightly rates across all rooms
    let newBaseAmount = 0;
    const cleanedRoomsData = roomsData.map((r, idx) => {
      const prices = (r.prices || []).map((p: any) => {
        const rate = Math.max(0, Number(p.sellRate) || 0);
        newBaseAmount += rate;
        return {
          date: String(p.date),
          sellRate: rate
        };
      });

      return {
        ...r,
        roomIndex: r.roomIndex !== undefined ? r.roomIndex : idx,
        prices
      };
    });

    const newTaxAmount = Number((newBaseAmount * 0.05).toFixed(2));
    const newTotalAmount = Number((newBaseAmount + newTaxAmount).toFixed(2));

    // Update webhookPayload
    let updatedWebhookPayload: any = booking.webhookPayload 
      ? JSON.parse(JSON.stringify(booking.webhookPayload)) 
      : { action: 'book', channel: booking.channel || 'Sunrise Resorts', rooms: [] };

    if (!Array.isArray(updatedWebhookPayload.rooms)) {
      updatedWebhookPayload.rooms = [];
    }

    // Sync webhookPayload.rooms with new prices
    cleanedRoomsData.forEach((cr, idx) => {
      const targetIdx = cr.roomIndex !== undefined ? cr.roomIndex : idx;
      if (updatedWebhookPayload.rooms[targetIdx]) {
        updatedWebhookPayload.rooms[targetIdx].prices = cr.prices;
        if (cr.roomCode && !updatedWebhookPayload.rooms[targetIdx].roomCode) {
          updatedWebhookPayload.rooms[targetIdx].roomCode = cr.roomCode;
        }
      } else {
        updatedWebhookPayload.rooms[targetIdx] = {
          roomCode: cr.roomCode || 'Standard',
          prices: cr.prices
        };
      }
    });

    const updatedBooking = await prisma.userRoomBooking.update({
      where: { id },
      data: {
        totalAmount: newTotalAmount,
        taxAmount: newTaxAmount,
        webhookPayload: updatedWebhookPayload
      }
    });

    return updatedBooking;
  }
}

export const bookingService = new BookingService();
