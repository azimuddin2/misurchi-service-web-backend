import mongoose, { startSession } from 'mongoose';
import { TPayment } from './payment.interface';
import { Order } from '../order/order.model';
import { Booking } from '../booking/booking.model';
import { Payment } from './payment.model';
import { User } from '../user/user.model';
import AppError from '../../errors/AppError';
import httpStatus from 'http-status';
import config from '../../config';
import StripePaymentService from '../../class/stripe';
import { Product } from '../product/product.model';
import { PAYMENT_STATUS, paymentSearchableFields } from './payment.constant';
import QueryBuilder from '../../builder/QueryBuilder';
import {
  buildLineItems,
  resolveReferenceDoc,
  resolveStripeCustomer,
  resolveVendorStripeAccount,
  upsertPendingPayment,
} from './payment.utils';
import { NotificationServices } from '../notification/notification.service';
import { ModeType } from '../notification/notification.interface';
import { ReferralServices } from '../referral/referral.service';
import { sendEmail } from '../../utils/sendEmail';
import {
  bookingConfirmedTemplate,
  halfPaymentReceivedTemplate,
} from './payment.emailTemplates';
import { orderPaymentConfirmedTemplate } from '../order/order.emailTemplates';

const createPayment = async (payload: TPayment) => {
  const session = await startSession();
  session.startTransaction();

  try {
    // STEP 1: Resolve reference doc + price
    const { referenceDoc, price } = await resolveReferenceDoc(payload);
    payload.price = price;

    // STEP 2: Upsert pending payment
    const payment = await upsertPendingPayment(payload, price, session);

    // STEP 3: Resolve Stripe customer
    const customerId = await resolveStripeCustomer(
      payment.user as string,
      session,
    );

    // STEP 4: Resolve vendor Stripe connected account
    const vendorStripeAccountId = await resolveVendorStripeAccount(
      payment.vendor as string,
      session,
    );

    // STEP 5: Build line items
    const lineItems = buildLineItems(payload.modelType, referenceDoc, price);

    // STEP 6: Checkout URLs
    const successUrl = `${config.server_url}/api/v1/payments/confirm-payment?sessionId={CHECKOUT_SESSION_ID}&paymentId=${payment._id}`;
    const cancelUrl = `${config.server_url}/api/v1/payments/cancel?paymentId=${payment._id}`;

    // STEP 7: Create Stripe Checkout Session
    const checkoutSession = await StripePaymentService.getCheckoutSession(
      lineItems,
      successUrl,
      cancelUrl,
      config.currency,
      customerId,
      vendorStripeAccountId, // ✅ transfer to vendor connected account
      undefined, // default platform fee
      { paymentId: String(payment._id) }, // ✅ ties this session to this payment
    );

    await session.commitTransaction();
    return checkoutSession?.url;
  } catch (error) {
    await session.abortTransaction();
    throw error;
  } finally {
    session.endSession();
  }
};

const confirmPayment = async (query: Record<string, any>) => {
  const { sessionId, paymentId } = query;

  if (!sessionId || !paymentId || !mongoose.Types.ObjectId.isValid(paymentId)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Invalid payment confirmation link',
    );
  }

  const session = await startSession();

  const year = new Date().getFullYear();

  const paymentPopulate = [
    { path: 'user', select: 'name _id email phoneNumber profile' },
    { path: 'vendor', select: 'name _id email phoneNumber profile' },
  ];

  // Set only once the Stripe session is proven to belong to this payment and
  // has not been applied yet. If confirming then fails, this charge is refunded.
  let refundablePaymentIntentId: string | undefined;

  try {
    const paymentSession =
      await StripePaymentService.getPaymentSession(sessionId);
    const paymentIntentId = paymentSession.payment_intent as string;

    const isPaid = await StripePaymentService.isPaymentSuccess(sessionId);
    if (!isPaid || !paymentIntentId)
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Payment session is not completed',
      );

    // ─── The Stripe session must belong to this payment ──────────
    const targetPayment = await Payment.findById(paymentId).populate<{
      user: { stripeCustomerId?: string } | null;
    }>('user', 'stripeCustomerId');

    if (!targetPayment)
      throw new AppError(httpStatus.NOT_FOUND, 'Payment not found');

    const boundPaymentId = paymentSession.metadata?.paymentId;

    // Sessions created before the paymentId metadata existed carry no binding;
    // for those, fall back to matching the Stripe customer. Checkout sessions
    // expire after 24 hours, so this fallback can be removed a day after deploy.
    const belongsToPayment = boundPaymentId
      ? boundPaymentId === String(paymentId)
      : Boolean(paymentSession.customer) &&
        paymentSession.customer === targetPayment.user?.stripeCustomerId;

    if (!belongsToPayment)
      throw new AppError(
        httpStatus.FORBIDDEN,
        'This payment session does not belong to this payment',
      );

    // A Stripe charge can pay for one payment only
    const usedElsewhere = await Payment.exists({
      paymentIntentId,
      _id: { $ne: paymentId },
    });

    if (usedElsewhere)
      throw new AppError(
        httpStatus.CONFLICT,
        'This payment session has already been used',
      );

    // Duplicate check — this payment was already confirmed (e.g. the success
    // URL was refreshed). Return it as-is: no second balance credit, referral
    // point, notification or email.
    const alreadyConfirmed = await Payment.findOne({
      _id: paymentId,
      status: PAYMENT_STATUS.paid,
    }).populate(paymentPopulate);

    if (alreadyConfirmed) {
      // The customer paid a second checkout session for a payment that was
      // already settled by another one — give that second charge back.
      if (
        boundPaymentId &&
        alreadyConfirmed.paymentIntentId &&
        alreadyConfirmed.paymentIntentId !== paymentIntentId
      ) {
        try {
          await StripePaymentService.refund(paymentIntentId);
        } catch (refundError: any) {
          console.error('Duplicate charge refund error:', refundError.message);
        }
      }

      return alreadyConfirmed;
    }

    refundablePaymentIntentId = paymentIntentId;

    session.startTransaction();

    // Only a payment that is not yet paid can be claimed, so two requests
    // arriving at the same time cannot both run the steps below.
    const payment = await Payment.findOneAndUpdate(
      { _id: paymentId, status: { $ne: PAYMENT_STATUS.paid } },
      { status: PAYMENT_STATUS.paid, paymentIntentId },
      { new: true, session },
    ).populate(paymentPopulate);

    if (!payment) {
      // Another request confirmed it between the check above and this update
      const confirmedMeanwhile = await Payment.findOne({
        _id: paymentId,
        status: PAYMENT_STATUS.paid,
      }).populate(paymentPopulate);

      if (confirmedMeanwhile) {
        await session.abortTransaction();
        return confirmedMeanwhile;
      }

      throw new AppError(httpStatus.NOT_FOUND, 'Payment not found');
    }

    let referenceDoc: any;
    let isOrderNewlyPaid = false;

    // ─── Product Order Payment ──────────────────────────────────
    if (payment.modelType === 'Order') {
      const orderBeforePayment = await Order.findById(payment.reference)
        .select('isPaid')
        .session(session);
      isOrderNewlyPaid = !orderBeforePayment?.isPaid;

      referenceDoc = await Order.findByIdAndUpdate(
        payment.reference,
        { trnId: payment.trnId, isPaid: true },
        { new: true, session },
      );

      for (const p of referenceDoc.products) {
        await Product.findByIdAndUpdate(
          p.product,
          { $inc: { stock: -p.quantity, totalSell: p.quantity } },
          { session },
        );
      }

      // 🔔 Order Payment Notifications
      await NotificationServices.insertNotificationIntoDB({
        receiver: payment.user,
        message: '✅ Order Confirmed — Payment Successful',
        description: `Your payment of $${payment.price} for order ${referenceDoc.orderId} has been received. Your order is now confirmed and being processed.`,
        reference: payment._id,
        model_type: ModeType.Payment,
      });

      await NotificationServices.insertNotificationIntoDB({
        receiver: payment.vendor,
        message: '💰 Payment Received for an Order',
        description: `A payment of $${payment.vendorAmount} has been received for order ${referenceDoc.orderId}. The order is now confirmed — please check your dashboard to start processing.`,
        reference: payment._id,
        model_type: ModeType.Payment,
      });

      // ─── Service Booking Payment ─────────────────────────────────
    } else if (payment.modelType === 'Booking') {
      const booking = await Booking.findById(payment.reference).session(
        session,
      );
      if (!booking) {
        throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
      }

      if (booking.paymentType === 'half') {
        const isFirstPayment = booking.paymentStatus === 'pending';

        if (isFirstPayment) {
          // ─── First 50% payment ───
          // Booking status becomes 'confirmed' in DB, but the email sent
          // is the "Partial Payment Received" template (not the full
          // "Booking Confirmed" template), since the remaining balance
          // is still due.
          referenceDoc = await Booking.findByIdAndUpdate(
            payment.reference,
            {
              status: 'confirmed',
              paymentStatus: 'half-paid',
              paidAmount: booking.price / 2,
              remainingAmount: booking.price / 2,
              trnId: payment.trnId,
              $push: { trnIds: payment.trnId },
              isPaid: false,
            },
            { new: true, session },
          );

          // 🔔 Half Payment (First 50%) Notifications
          await NotificationServices.insertNotificationIntoDB({
            receiver: payment.user,
            message: '💳 First Payment Received!',
            description: `Your first payment of $${booking.price / 2} for "${booking.serviceName}" has been received. Please complete the remaining $${booking.price / 2} to fully confirm your booking.`,
            reference: payment._id,
            model_type: ModeType.Payment,
          });

          await NotificationServices.insertNotificationIntoDB({
            receiver: payment.vendor,
            message: '💰 First Half Payment Received',
            description: `A partial payment of $${booking.price / 2} has been made for "${booking.serviceName}". The remaining balance of $${booking.price / 2} is still pending.`,
            reference: payment._id,
            model_type: ModeType.Payment,
          });

          // ✅ referenceDoc is assigned above — safe to use referenceDoc.date here
          const bookingDate = new Date(referenceDoc.date).toLocaleDateString(
            'en-US',
            { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
          );

          // 📧 "Partial Payment Received" template — no "Confirmed" wording
          await sendEmail(
            referenceDoc.email,
            `💳 Partial Payment Received — ${booking.serviceName}`,
            halfPaymentReceivedTemplate(
              referenceDoc,
              booking.serviceName,
              bookingDate,
              referenceDoc.time,
              year,
              booking.price / 2, // paidAmount
              booking.price / 2, // remainingAmount
            ),
          );
        } else {
          // ─── Second (final) 50% payment — booking is now FULLY paid ───
          referenceDoc = await Booking.findByIdAndUpdate(
            payment.reference,
            {
              status: 'confirmed',
              paymentStatus: 'paid',
              paidAmount: booking.price,
              remainingAmount: 0,
              trnId: payment.trnId,
              $push: { trnIds: payment.trnId },
              isPaid: true,
            },
            { new: true, session },
          );

          // 🔔 Half Payment (Final 50%) Notifications
          await NotificationServices.insertNotificationIntoDB({
            receiver: payment.user,
            message: '🎉 Booking Fully Paid & Confirmed!',
            description: `Your final payment of $${booking.price / 2} for "${booking.serviceName}" has been received. Your booking is now fully confirmed. We look forward to serving you!`,
            reference: payment._id,
            model_type: ModeType.Payment,
          });

          await NotificationServices.insertNotificationIntoDB({
            receiver: payment.vendor,
            message: '💰 Full Payment Received — Booking Confirmed',
            description: `The final payment of $${booking.price / 2} for "${booking.serviceName}" has been completed. The booking is now fully confirmed. Please be ready to deliver your best service!`,
            reference: payment._id,
            model_type: ModeType.Payment,
          });

          // ✅ referenceDoc is assigned above — safe to use referenceDoc.date here
          const bookingDate = new Date(referenceDoc.date).toLocaleDateString(
            'en-US',
            { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
          );

          // 📧 Booking fully paid now — "Confirmed" template applies
          await sendEmail(
            referenceDoc.email,
            `✅ Booking Confirmed — ${booking.serviceName}`,
            bookingConfirmedTemplate(
              referenceDoc,
              booking.serviceName,
              bookingDate,
              referenceDoc.time,
              year,
              booking.price, // full amount — fully paid now
            ),
          );
        }
      } else {
        // ─── Full / one-time payment — booking is FULLY paid ───
        referenceDoc = await Booking.findByIdAndUpdate(
          payment.reference,
          {
            status: 'confirmed',
            paymentStatus: 'paid',
            paidAmount: booking.price,
            remainingAmount: 0,
            trnId: payment.trnId,
            $push: { trnIds: payment.trnId },
            isPaid: true,
          },
          { new: true, session },
        );

        // 🔔 Full Payment Notifications
        await NotificationServices.insertNotificationIntoDB({
          receiver: payment.user,
          message: '🎉 Payment Successful — Booking Confirmed!',
          description: `Your full payment of $${booking.price} for "${booking.serviceName}" has been received. Your booking is confirmed and we can't wait to serve you!`,
          reference: payment._id,
          model_type: ModeType.Payment,
        });

        await NotificationServices.insertNotificationIntoDB({
          receiver: payment.vendor,
          message: '💰 Full Payment Received — Booking Confirmed',
          description: `A full payment of $${payment.vendorAmount} has been received for "${booking.serviceName}". The booking is confirmed — please prepare accordingly.`,
          reference: payment._id,
          model_type: ModeType.Payment,
        });

        // ✅ referenceDoc is assigned above — safe to use referenceDoc.date here
        const bookingDate = new Date(referenceDoc.date).toLocaleDateString(
          'en-US',
          { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
        );

        // 📧 Full payment — "Confirmed" template applies
        await sendEmail(
          referenceDoc.email,
          `✅ Booking Confirmed — ${booking.serviceName}`,
          bookingConfirmedTemplate(
            referenceDoc,
            booking.serviceName,
            bookingDate,
            referenceDoc.time,
            year,
            booking.price, // full amount — fully paid now
          ),
        );
      }
    }

    await User.findByIdAndUpdate(
      payment.vendor,
      { $inc: { balance: payment.vendorAmount } },
      { session },
    );

    await session.commitTransaction();
    refundablePaymentIntentId = undefined; // confirmed — nothing to refund from here on

    // Referral points only for a payment that is committed (never throws)
    const referredUserId = (payment.user as any)._id;
    await ReferralServices.awardReferralPoint(referredUserId);

    // 📧 Order confirmation email — sent only after the payment is committed.
    // A failed email must never reach the catch below, which refunds the payment.
    if (payment.modelType === 'Order' && referenceDoc && isOrderNewlyPaid) {
      try {
        await sendEmail(
          referenceDoc.customerEmail,
          `✅ Order Confirmed — ${referenceDoc.orderId}`,
          orderPaymentConfirmedTemplate(
            referenceDoc,
            payment.price,
            payment.trnId,
            year,
          ),
        );
      } catch (emailError: any) {
        console.error(
          'Order confirmation email error:',
          emailError?.message ?? emailError,
        );
      }
    }

    return payment;
  } catch (error: any) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    if (refundablePaymentIntentId) {
      // A request running at the same time may have confirmed this exact
      // charge — then the payment is fine and must not be refunded.
      const confirmedMeanwhile = await Payment.findOne({
        _id: paymentId,
        status: PAYMENT_STATUS.paid,
        paymentIntentId: refundablePaymentIntentId,
      }).populate(paymentPopulate);

      if (confirmedMeanwhile) return confirmedMeanwhile;

      // The customer was charged but the payment could not be recorded
      try {
        await StripePaymentService.refund(refundablePaymentIntentId);
      } catch (refundError: any) {
        console.error('Refund error:', refundError.message);
      }
    }

    if (error instanceof AppError) throw error;
    throw new AppError(httpStatus.BAD_GATEWAY, error.message);
  } finally {
    session.endSession();
  }
};

const cancelPayment = async (paymentId: string) => {
  if (!paymentId || !mongoose.Types.ObjectId.isValid(paymentId))
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid paymentId');

  const session = await startSession();
  session.startTransaction();

  try {
    const payment = await Payment.findById(paymentId).session(session);
    if (!payment) throw new AppError(httpStatus.NOT_FOUND, 'Payment not found');
    if (payment.status === 'paid')
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Cannot cancel a paid deposit',
      );

    payment.status = 'cancelled';
    await payment.save({ session });

    await session.commitTransaction();
    return payment;
  } catch (error) {
    await session.abortTransaction();
    throw error;
  } finally {
    session.endSession();
  }
};

const getAllPaymentFromDB = async (query: Record<string, unknown>) => {
  const { vendor, ...filters } = query;

  if (!vendor || !mongoose.Types.ObjectId.isValid(vendor as string)) {
    throw new AppError(400, 'Invalid Vendor ID');
  }

  //✅ If searchTerm is present, find matching user IDs based on email or fullName
  let matchingUserIds: any = [];
  if (filters.searchTerm) {
    const matchingUsers = await User.find({
      $or: [
        { email: { $regex: filters.searchTerm, $options: 'i' } },
        { fullName: { $regex: filters.searchTerm, $options: 'i' } },
      ],
    }).select('_id');
    matchingUserIds = matchingUsers.map((u) => u._id);
  }

  const paymentQuery = Payment.find({ vendor, isDeleted: false })
    .populate('vendor', 'businessName email')
    .populate('user', 'fullName email phone image role')
    .populate({
      path: 'reference',
      select:
        'orderId bookingId products serviceName serviceImage service date time duration price status',
      populate: {
        path: 'service',
        select: 'name images',
        strictPopulate: false,
      },
    });

  const queryBuilder = new QueryBuilder(paymentQuery, filters)
    .search(paymentSearchableFields)
    .filter()
    .sort()
    .paginate()
    .fields();

  // ✅ user ids filtering logic
  if (matchingUserIds.length > 0) {
    const existing$or = (queryBuilder.finalFilter.$or as any[]) || [];
    queryBuilder.finalFilter.$or = [
      ...existing$or,
      { user: { $in: matchingUserIds } },
    ];
    // ✅ updated filter application to the query
    queryBuilder.modelQuery = queryBuilder.modelQuery.find({
      ...queryBuilder.finalFilter,
    });
  }

  const meta = await queryBuilder.countTotal();
  const result = await queryBuilder.modelQuery;

  return { meta, result };
};

const getAllPaymentByAdminFromDB = async (query: Record<string, unknown>) => {
  const { ...filters } = query;

  const paymentQuery = Payment.find({ isDeleted: false, status: 'paid' })
    .populate('vendor', 'businessName email')
    .populate('user')
    .populate({
      path: 'reference',
      select: 'orderId bookingId',
    });

  const queryBuilder = new QueryBuilder(paymentQuery, filters)
    .search([''])
    .filter()
    .sort()
    .paginate()
    .fields();

  const meta = await queryBuilder.countTotal();
  const result = await queryBuilder.modelQuery;

  return { meta, result };
};

export const PaymentServices = {
  createPayment,
  confirmPayment,
  cancelPayment,
  getAllPaymentFromDB,
  getAllPaymentByAdminFromDB,
};
