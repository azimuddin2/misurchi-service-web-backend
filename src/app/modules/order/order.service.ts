import mongoose, { Types } from 'mongoose';
import AppError from '../../errors/AppError';
import { TProduct } from '../product/product.interface';
import { Product } from '../product/product.model';
import { TOrder, TOrderRequest, TOrderStatus } from './order.interface';
import { Order } from './order.model';
import { UploadedFiles } from '../../interface/common.interface';
import {
  deleteManyFromS3,
  uploadManyToS3,
} from '../../utils/awsS3FileUploader';
import QueryBuilder from '../../builder/QueryBuilder';
import { orderSearchableFields } from './order.constant';
import { generateOrderId } from './order.utils';
import { NotificationServices } from '../notification/notification.service';
import { ModeType } from '../notification/notification.interface';
import { sendEmail } from '../../utils/sendEmail';
import {
  orderDeliveredTemplate,
  orderReceivedTemplate,
  orderRequestApprovedTemplate,
  orderRequestRejectedTemplate,
  orderRequestSubmittedTemplate,
  orderShippedTemplate,
} from './order.emailTemplates';

const createOrderIntoDB = async (payload: TOrder) => {
  // Assign backend-specific order id
  payload.orderId = generateOrderId();

  // 1️⃣ Validate ObjectIds
  if (!Types.ObjectId.isValid(payload?.vendor)) {
    throw new AppError(400, 'Invalid Vendor ID');
  }
  if (!Types.ObjectId.isValid(payload?.buyer)) {
    throw new AppError(400, 'Invalid Buyer ID');
  }

  // 2️⃣ Validate each product
  for (const item of payload.products) {
    if (!Types.ObjectId.isValid(item.product)) {
      throw new AppError(400, `Invalid Product ID: ${item.product}`);
    }

    const product: TProduct | null = await Product.findById(item.product);
    if (!product) {
      throw new AppError(404, `Product not found: ${item.product}`);
    }

    // 3️⃣ Check stock
    if (product.quantity < item.quantity) {
      throw new AppError(
        400,
        `Insufficient stock for ${product.name}. Only ${product.quantity} left`,
      );
    }
  }

  // 4️⃣ Create order
  const order = await Order.create(payload);
  if (!order) {
    throw new AppError(400, 'Failed to create order');
  }

  // 5️⃣ Deduct stock (after order created successfully)
  for (const item of payload.products) {
    await Product.findByIdAndUpdate(item.product, {
      $inc: { quantity: -item.quantity },
    });
  }

  // 6️⃣ Send notifications — buyer & vendor
  await Promise.all([
    NotificationServices.insertNotificationIntoDB({
      receiver: order.buyer,
      message: '🛍️ Order Received — Payment Pending',
      description: `We have received your order ${order.orderId}. Please complete your payment — your order will be confirmed and processed only after payment.`,
      reference: order._id,
      model_type: ModeType.Order,
    }),

    NotificationServices.insertNotificationIntoDB({
      receiver: order.vendor,
      message: '📦 New Order Received',
      description: `You have a new order ${order.orderId} awaiting payment. Please start fulfillment only after the payment is confirmed.`,
      reference: order._id,
      model_type: ModeType.Order,
    }),
  ]);

  // 7️⃣ Send acknowledgment email to customer (not a confirmation — payment is still pending)
  const year = new Date().getFullYear();

  await sendEmail(
    order.customerEmail,
    `🛍️ Order Received – Payment Pending — ${order.orderId}`,
    orderReceivedTemplate(order, year),
  );

  return order;
};

const getAllOrderByUserFromDB = async (query: Record<string, unknown>) => {
  const { vendor, requestType, ...filters } = query;

  if (!vendor || !mongoose.Types.ObjectId.isValid(vendor as string)) {
    throw new AppError(400, 'Invalid Vendor ID');
  }

  // Base query -> always exclude deleted products
  let orderQuery = Order.find({ vendor, isDeleted: false })
    .populate({
      path: 'buyer',
      select: 'fullName email phone image',
    })
    .populate({
      path: 'vendor',
      select: 'businessName email phone image',
    });

  // ✅ Custom filter for order request type (cancelled | return)
  if (requestType && ['cancelled', 'return'].includes(requestType as string)) {
    orderQuery = orderQuery.find({ 'request.type': requestType });
  }

  const queryBuilder = new QueryBuilder(orderQuery, filters)
    .search(orderSearchableFields)
    .filter()
    .sort()
    .paginate()
    .fields();

  const meta = await queryBuilder.countTotal();
  const result = await queryBuilder.modelQuery;

  return { meta, result };
};

const getOrdersByEmailFromDB = async (email: string) => {
  if (!email) {
    throw new AppError(400, 'Email is required');
  }

  const bookings = await Order.find({ customerEmail: email, isDeleted: false })
    .populate({
      path: 'vendor',
      select: 'businessName email phone userId',
      populate: {
        path: 'userId',
        select: '_id fullName email image',
      },
    })
    .sort({ createdAt: -1 })
    .select('-__v -isDeleted');

  return bookings;
};

const getOrderByIdFromDB = async (id: string) => {
  const result = await Order.findById(id)
    .populate('product')
    .populate('vendor');

  if (!result) {
    throw new AppError(404, 'This Order not found');
  }

  if (result.isDeleted === true) {
    throw new AppError(400, 'This order has been deleted');
  }

  return result;
};

const requestOrderIntoDB = async (
  orderId: string,
  payload: Partial<TOrderRequest>,
  files?: any,
) => {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new AppError(404, 'Order not found');
  }

  const { deleteKey, ...requestData } = payload;

  // 1️⃣ Handle image upload
  if (files) {
    const { images } = files as UploadedFiles;

    if (images?.length) {
      const imgsArray = images.map((image) => ({
        file: image,
        path: `images/order`,
      }));

      console.log(imgsArray);

      try {
        payload.images = await uploadManyToS3(imgsArray);
      } catch (error) {
        throw new AppError(500, 'Image upload failed');
      }
    }
  }

  // 2️⃣ Handle image deletion
  if (deleteKey && deleteKey.length > 0) {
    const newKey = deleteKey?.map((key: any) => `images/order/${key}`);

    if (newKey.length > 0) {
      await deleteManyFromS3(newKey); // Delete images from S3
      // Remove deleted images from the product
      await Product.findByIdAndUpdate(
        orderId,
        {
          $pull: { images: { key: { $in: deleteKey } } },
        },
        { new: true },
      );
    }
  }

  // 3️⃣ Prepare update object
  const update: any = {
    $set: {
      'request.type': requestData.type ?? order.request?.type ?? 'none',
      'request.reason': requestData.reason ?? order.request?.reason,
      'request.vendorApproved':
        requestData.vendorApproved ?? order.request?.vendorApproved,
      'request.updatedAt': new Date(),
    },
  };

  if (requestData.images?.length) {
    update.$push = { 'request.images': { $each: requestData.images } };
  }

  // 4️⃣ Update DB
  try {
    const updatedOrder = await Order.findByIdAndUpdate(orderId, update, {
      new: true,
    });

    if (!updatedOrder) {
      throw new AppError(400, 'Order request update failed');
    }

    // 5️⃣ Notify vendor + customer, and send email
    if (requestData.type === 'cancelled' || requestData.type === 'return') {
      const requestLabel =
        requestData.type === 'cancelled' ? 'Cancellation' : 'Return';

      // Vendor notification
      await NotificationServices.insertNotificationIntoDB({
        receiver: updatedOrder.vendor,
        message: `⚠️ Order ${requestLabel} Request`,
        description: `A customer has requested a ${requestLabel.toLowerCase()} for order #${updatedOrder.orderId}. Please review and respond from your dashboard.`,
        reference: updatedOrder._id,
        model_type: ModeType.Order,
      });

      // Customer notification
      await NotificationServices.insertNotificationIntoDB({
        receiver: updatedOrder.buyer,
        message: `📋 ${requestLabel} Request Submitted`,
        description: `Your ${requestLabel.toLowerCase()} request for order #${updatedOrder.orderId} has been submitted. Please wait for vendor approval.`,
        reference: updatedOrder._id,
        model_type: ModeType.Order,
      });

      // 6️⃣ Send email to customer confirming the request was received
      const year = new Date().getFullYear();

      await sendEmail(
        updatedOrder.customerEmail,
        `📋 ${requestLabel} Request Submitted — #${updatedOrder.orderId}`,
        orderRequestSubmittedTemplate(
          updatedOrder,
          requestLabel,
          requestData.reason,
          year,
        ),
      );
    }

    return updatedOrder;
  } catch (error) {
    throw new AppError(500, 'Order request update failed');
  }
};

const updateOrderStatusIntoDB = async (
  id: string,
  payload: { status: TOrderStatus },
) => {
  const isOrderExists = await Order.findById(id);

  if (!isOrderExists) {
    throw new AppError(404, 'This order is not found');
  }

  // An order is confirmed and processed only after payment
  if (payload.status !== 'pending' && !isOrderExists.isPaid) {
    throw new AppError(
      400,
      'Payment for this order is still pending. An order can be shipped or delivered only after the payment is completed.',
    );
  }

  const isStatusChanged = isOrderExists.status !== payload.status;

  const result = await Order.findByIdAndUpdate(
    id,
    { status: payload.status },
    { new: true },
  );

  // Same status sent again — nothing new to tell the buyer
  if (!isStatusChanged) {
    return result;
  }

  // 🔔 Notify buyer
  const statusNotifications: Record<
    TOrderStatus,
    { message: string; description: string }
  > = {
    pending: {
      message: 'Order Status Updated',
      description: `The status of your order ${isOrderExists.orderId} has been updated to "pending".`,
    },
    shipped: {
      message: '🚚 Order Shipped',
      description: `Your order ${isOrderExists.orderId} has been shipped and is on its way to you.`,
    },
    delivered: {
      message: '📦 Order Delivered',
      description: `Your order ${isOrderExists.orderId} has been delivered. We hope you love your purchase!`,
    },
  };

  await NotificationServices.insertNotificationIntoDB({
    receiver: isOrderExists.buyer,
    ...statusNotifications[payload.status],
    reference: result?._id,
    model_type: ModeType.Order,
  });

  // 📧 Email the buyer when the order is shipped, and again when it is delivered
  const year = new Date().getFullYear();

  if (payload.status === 'shipped') {
    await sendEmail(
      isOrderExists.customerEmail,
      `🚚 Order Shipped — ${isOrderExists.orderId}`,
      orderShippedTemplate(isOrderExists, year),
    );
  }

  if (payload.status === 'delivered') {
    await sendEmail(
      isOrderExists.customerEmail,
      `📦 Order Delivered — ${isOrderExists.orderId}`,
      orderDeliveredTemplate(isOrderExists, year),
    );
  }

  return result;
};

const orderApprovedRequestIntoDB = async (
  orderId: string,
  vendorApproved: boolean,
) => {
  // 1️⃣ Find the order
  const order = await Order.findById(orderId);
  if (!order) {
    throw new AppError(404, 'Order not found');
  }

  // 2️⃣ Check if request exists
  if (!order.request || order.request.type === 'none') {
    throw new AppError(400, 'No request submitted for this order');
  }

  // 3️⃣ Update vendorApproved and updatedAt
  order.request.vendorApproved = Boolean(vendorApproved);

  // 4️⃣ Save the updated order
  const updatedOrder = await order.save();

  // 5️⃣ Notify + email buyer based on approval
  const requestLabel =
    order.request.type === 'cancelled' ? 'Cancellation' : 'Return';
  const year = new Date().getFullYear();

  if (vendorApproved) {
    await NotificationServices.insertNotificationIntoDB({
      receiver: order.buyer,
      message: `✅ ${requestLabel} Request Approved`,
      description: `Your ${requestLabel.toLowerCase()} request for order #${order.orderId} has been approved by the vendor.`,
      reference: order._id,
      model_type: ModeType.Order,
    });

    await sendEmail(
      order.customerEmail,
      `✅ ${requestLabel} Request Approved — #${order.orderId}`,
      orderRequestApprovedTemplate(order, requestLabel, year),
    );
  } else {
    await NotificationServices.insertNotificationIntoDB({
      receiver: order.buyer,
      message: `❌ ${requestLabel} Request Rejected`,
      description: `Your ${requestLabel.toLowerCase()} request for order #${order.orderId} has been declined by the vendor.`,
      reference: order._id,
      model_type: ModeType.Order,
    });

    await sendEmail(
      order.customerEmail,
      `❌ ${requestLabel} Request Declined — #${order.orderId}`,
      orderRequestRejectedTemplate(order, requestLabel, year),
    );
  }

  return updatedOrder;
};

export const OrderServices = {
  createOrderIntoDB,
  getAllOrderByUserFromDB,
  getOrdersByEmailFromDB,
  getOrderByIdFromDB,
  requestOrderIntoDB,
  updateOrderStatusIntoDB,
  orderApprovedRequestIntoDB,
};
