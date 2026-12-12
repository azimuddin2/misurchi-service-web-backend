import mongoose, { PipelineStage } from 'mongoose';
import QueryBuilder from '../../builder/QueryBuilder';
import AppError from '../../errors/AppError';
import { UploadedFiles } from '../../interface/common.interface';
import {
  deleteManyFromS3,
  uploadManyToS3,
} from '../../utils/awsS3FileUploader';
import { packageSearchableFields } from './packages.constant';
import { TPackages, TServiceSlots, TSlot } from './packages.interface';
import { Packages } from './packages.model';
import { generateServiceId, generateTimeSlots } from './packages.utils';
import { Booking } from '../booking/booking.model';
import { Vendor } from '../vendor/vendor.model';
import { User } from '../user/user.model';
import { TeamMember } from '../teamMember/teamMember.model';
import { DateTime } from 'luxon';
import {
  getVendorTimeZoneInfo,
  parseTimeToMinutes,
  resolveTimeZone,
} from '../booking/booking.utils';

const createPackagesIntoDB = async (payload: TPackages, files: any) => {
  // Check vendor existence
  const vendorExists = await Vendor.findById({
    _id: payload.vendor,
    isDeleted: false,
  });
  if (!vendorExists) {
    throw new Error('Vendor not found');
  }

  // Check user existence
  const userExists = await User.findById({
    _id: payload.user,
    isDeleted: false,
  }).select('role');

  if (!userExists) {
    throw new Error('User not found');
  }

  if (userExists?.role !== 'vendor') {
    throw new AppError(403, 'Only vendor can perform this action');
  }

  // Assign backend-specific service code
  payload.serviceId = generateServiceId();

  // Handle image upload to S3
  if (files) {
    const { images } = files as UploadedFiles;

    if (!images?.length) {
      throw new AppError(404, 'At least one image is required');
    }

    if (images?.length) {
      const imgsArray = images.map((image) => ({
        file: image,
        path: `images/service`,
      }));

      // uploadManyToS3 throws an AppError that names the S3 failure
      payload.images = await uploadManyToS3(imgsArray);
    }
  }

  const result = await Packages.create(payload);
  if (!result) {
    throw new AppError(400, 'Failed to create service');
  }

  return result;
};

const getAllPackagesFromDB = async (query: Record<string, unknown>) => {
  const {
    minPrice,
    maxPrice,
    minDiscount,
    maxDiscount,
    type,
    recommended,
    isOnSale,
    sortBy,
    sortOrder,
    searchTerm,
    page = 1,
    limit = 9,
  } = query;

  const isSet = (val: unknown) =>
    val !== undefined && String(val).trim() !== '';

  const pageNum = Math.max(Number(page), 1);
  const limitNum = Math.max(Number(limit), 1);
  const skip = (pageNum - 1) * limitNum;

  const sortField =
    sortBy === 'rating' ? 'avgRating' : String(sortBy || 'createdAt');
  const sortDir = sortOrder === 'asc' ? 1 : -1;

  // ✅ BASE MATCH (FIXED REGEX)
  const baseMatch: Record<string, any> = { isDeleted: false };

  if (sortBy === 'rating') {
    baseMatch.avgRating = { $gt: 0 };
  }

  if (isSet(type)) {
    baseMatch.type = {
      $in: String(type)
        .split(',')
        .map((t) => t.trim()),
    };
  }

  if (isSet(recommended)) {
    baseMatch.recommendedType = {
      $in: String(recommended)
        .split(',')
        .map((r) => r.trim()),
    };
  }

  if (isOnSale === 'true' || isOnSale === true) {
    baseMatch.savedServices = {
      $elemMatch: {
        discount: { $exists: true, $nin: [null, '', 'none', '0'] },
      },
    };
  }

  // ✅ COMPUTED ONLY IF NEEDED
  const hasPriceFilter = isSet(minPrice) || isSet(maxPrice);
  const hasDiscountFilter = isSet(minDiscount) || isSet(maxDiscount);

  const computedStages: PipelineStage[] = [];
  if (hasPriceFilter || hasDiscountFilter) {
    computedStages.push({
      $addFields: {
        _firstService: { $arrayElemAt: ['$savedServices', 0] },
      },
    });

    computedStages.push({
      $addFields: {
        // ✅ finalPrice use, actual price already calculated
        _price: { $toDouble: '$_firstService.finalPrice' },
        _discount: {
          $cond: {
            if: {
              $in: ['$_firstService.discount', ['none', '', null]],
            },
            then: 0,
            else: {
              $toInt: {
                $replaceAll: {
                  input: '$_firstService.discount',
                  find: '%',
                  replacement: '',
                },
              },
            },
          },
        },
      },
    });

    const match: Record<string, any> = {};

    if (hasPriceFilter) {
      match._price = {};
      if (isSet(minPrice)) match._price.$gte = Number(minPrice);
      if (isSet(maxPrice)) match._price.$lte = Number(maxPrice);
    }

    if (hasDiscountFilter) {
      match._discount = {};
      if (isSet(minDiscount)) match._discount.$gte = Number(minDiscount);
      if (isSet(maxDiscount)) match._discount.$lte = Number(maxDiscount);
    }

    computedStages.push({ $match: match });
  }

  // ✅ FINAL PIPELINE
  const pipeline: PipelineStage[] = [
    { $match: baseMatch },

    ...computedStages,

    // 🔥 PROJECT (BIGGEST FIX)
    {
      $project: {
        name: 1,
        type: 1,
        recommendedType: 1,
        savedServices: 1,
        images: 1,
        status: 1,
        reviews: 1,
        avgRating: 1,
        isDeleted: 1,
        vendor: 1,
        createdAt: 1,
      },
    },

    // 🔥 OPTIMIZED VENDOR LOOKUP
    {
      $lookup: {
        from: 'vendors',
        let: { vendorId: '$vendor' },
        pipeline: [
          { $match: { $expr: { $eq: ['$_id', '$$vendorId'] } } },
          {
            $project: {
              businessName: 1,
              image: 1,
              country: 1,
              state: 1,
              zipCode: 1,
            },
          },
        ],
        as: 'vendor',
      },
    },

    // ✅ search match
    ...(isSet(searchTerm)
      ? [
          {
            $match: {
              $or: [
                { name: { $regex: String(searchTerm), $options: 'i' } },
                {
                  'vendor.businessName': {
                    $regex: String(searchTerm),
                    $options: 'i',
                  },
                },
                {
                  'vendor.zipCode': {
                    $regex: String(searchTerm),
                    $options: 'i',
                  },
                },
                {
                  'vendor.country': {
                    $regex: String(searchTerm),
                    $options: 'i',
                  },
                },
                {
                  'vendor.state': {
                    $regex: String(searchTerm),
                    $options: 'i',
                  },
                },
                {
                  'vendor.street': {
                    $regex: String(searchTerm),
                    $options: 'i',
                  },
                },
              ],
            },
          },
        ]
      : []),

    {
      $addFields: {
        vendor: { $arrayElemAt: ['$vendor', 0] },
        _price: '$$REMOVE',
        _discount: '$$REMOVE',
        _firstService: '$$REMOVE',
      },
    },

    // ❌ REMOVE USER LOOKUP (not needed)
    { $sort: { [sortField]: sortDir } },

    {
      $facet: {
        data: [{ $skip: skip }, { $limit: limitNum }],
        totalCount: [{ $count: 'total' }],
      },
    },
  ];

  const [facetResult] = await Packages.aggregate(pipeline);

  const result = facetResult?.data || [];
  const total = facetResult?.totalCount?.[0]?.total || 0;

  return {
    meta: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPage: Math.ceil(total / limitNum),
      totalDoc: total,
    },
    result,
  };
};

const getAllPackagesByVendorFromDB = async (query: Record<string, unknown>) => {
  const { vendorId, ...filters } = query;

  if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId as string)) {
    throw new AppError(400, 'Invalid Vendor ID');
  }

  // Base query -> always exclude deleted packages service
  let packagesQuery = Packages.find({
    vendor: vendorId,
    isDeleted: false,
  })
    .select(
      'name images type recommendedType status savedServices createdAt status serviceId',
    )
    .populate({
      path: 'vendor',
      select: 'businessName image country state',
    })
    .populate({
      path: 'reviews',
      select: '_id rating review user',
    });

  const queryBuilder = new QueryBuilder(packagesQuery, filters)
    .search(packageSearchableFields)
    .filter()
    .sort()
    .paginate()
    .fields();

  const meta = await queryBuilder.countTotal();
  const result = await queryBuilder.modelQuery;

  return { meta, result };
};

const getPackagesByIdFromDB = async (id: string) => {
  const result = await Packages.findById(id)
    .populate('vendor')
    .populate('user')
    .populate({
      path: 'reviews',
      select: '_id rating review user',
    });

  if (!result) {
    throw new AppError(404, 'This service not found');
  }

  // Booking and reschedule pages use this to show "today" and past slots on
  // the vendor's clock, the same clock the booking API validates against
  const vendor = result.vendor as unknown as { timeZone?: string } | null;

  return {
    ...result.toObject(),
    vendorTimeZone: getVendorTimeZoneInfo(vendor?.timeZone),
  };
};

const updatePackagesIntoDB = async (
  id: string,
  payload: Partial<TPackages>,
  files: any,
) => {
  const isPackagesExists = await Packages.findById(id);
  if (!isPackagesExists) throw new AppError(404, 'This service is not found');

  const { deleteKey, images, ...updateData } = payload;

  let uploadedImages: { url: string; key: string }[] = [];

  // ✅ Handle new uploads
  if (files) {
    const { images } = files as UploadedFiles;

    if (images?.length) {
      const imgsArray = images.map((image) => ({
        file: image,
        path: `images/service`,
      }));

      uploadedImages = await uploadManyToS3(imgsArray);
      console.log(uploadedImages, { id }, 'Uploaded to S3');
    }
  }

  // ✅ Handle deletions
  if (deleteKey && deleteKey.length > 0) {
    const newKey = deleteKey.map((key: any) => `images/service/${key}`);

    await deleteManyFromS3(newKey);
    await Packages.findByIdAndUpdate(
      id,
      { $pull: { images: { key: { $in: deleteKey } } } },
      { new: true },
    );
  }

  // ✅ Add new uploaded images to DB
  if (uploadedImages.length > 0) {
    await Packages.findByIdAndUpdate(
      id,
      { $push: { images: { $each: uploadedImages } } },
      { new: true },
    );
  }

  // ✅ Update other fields
  const result = await Packages.findByIdAndUpdate(id, updateData, {
    new: true,
  });

  if (!result) throw new AppError(400, 'Service update failed');

  return result;
};

const deletePackagesFromDB = async (id: string) => {
  const isPackagesExists = await Packages.findById(id);

  if (!isPackagesExists) {
    throw new AppError(404, 'This service is not found');
  }

  const result = await Packages.findByIdAndUpdate(
    id,
    { isDeleted: true },
    { new: true },
  );
  if (!result) {
    throw new AppError(400, 'Failed to delete service');
  }

  return result;
};

const updatePackagesStatusIntoDB = async (
  id: string,
  payload: { status: string },
) => {
  const isPackagesExists = await Packages.findById(id);

  if (!isPackagesExists) {
    throw new AppError(404, 'This service is not found');
  }

  const result = await Packages.findByIdAndUpdate(id, payload, { new: true });
  return result;
};

const updatePackagesHighlightStatusIntoDB = async (
  id: string,
  payload: { highlightStatus: string },
) => {
  const isPackagesExists = await Packages.findById(id);

  if (!isPackagesExists) {
    throw new AppError(404, 'This service is not found');
  }

  const result = await Packages.findByIdAndUpdate(id, payload, { new: true });
  return result;
};

const getAvailabilityFromDB = async (
  query: Record<string, unknown>,
): Promise<TServiceSlots[]> => {
  const { serviceId, date: rawDate } = query as {
    serviceId: string;
    date: string;
  };
  if (!serviceId || !rawDate)
    throw new AppError(400, 'Missing serviceId or date');

  const date = String(rawDate).slice(0, 10);

  const service = await Packages.findOne({ serviceId }).lean();
  if (!service) throw new AppError(404, 'Service not found');

  const vendorData = await Vendor.findById(service.vendor).lean();
  // Same timezone handling as booking creation, so a slot shown here is bookable
  const vendorTimezone = resolveTimeZone(vendorData?.timeZone);

  const now = DateTime.now().setZone(vendorTimezone);
  const selectedDate = DateTime.fromISO(date, { zone: vendorTimezone });
  if (!now.isValid || !selectedDate.isValid)
    throw new AppError(400, 'Invalid date or vendor timezone');

  const todayStr = now.toFormat('yyyy-MM-dd');
  if (date < todayStr) return [];

  const isToday = date === todayStr;
  const currentMinutes = now.hour * 60 + now.minute;

  const dayOfWeek = selectedDate.setLocale('en').toFormat('cccc').toLowerCase();

  const weeklySchedule = service.availability?.weeklySchedule || {};
  const schedule = weeklySchedule[dayOfWeek as keyof typeof weeklySchedule];

  if (!schedule?.enabled) return [];

  const totalMembers = await TeamMember.countDocuments({
    vendor: service.vendor,
    role: 'team_member',
    isActive: true,
    isDeleted: false,
  });
  const effectiveCapacity = totalMembers > 0 ? totalMembers : 1;

  const result: TServiceSlots[] = [];

  for (const savedService of service.savedServices) {
    let slotDuration = 60;
    if (savedService.duration.includes('hr'))
      slotDuration = parseFloat(savedService.duration) * 60;
    else if (savedService.duration.includes('min'))
      slotDuration = parseInt(savedService.duration, 10);

    const allSlots = generateTimeSlots(
      schedule.startTime,
      schedule.endTime,
      slotDuration,
    );

    const slots = isToday
      ? allSlots.filter(
          (slot) =>
            parseTimeToMinutes(slot.time.split(' - ')[0]) > currentMinutes,
        )
      : allSlots;

    const bookedCountAgg = await Booking.aggregate([
      {
        $match: {
          serviceId,
          date,
          serviceItemId: savedService.id,
          status: { $ne: 'cancelled' },
        },
      },
      {
        $group: {
          _id: '$time',
          count: { $sum: 1 },
        },
      },
    ]);

    const bookedCountMap = new Map<string, number>(
      bookedCountAgg.map((b: any) => [b._id, b.count]),
    );

    const slotsWithStatus: TSlot[] = slots.map((slot) => {
      const bookedCount = bookedCountMap.get(slot.time) || 0;
      return {
        ...slot,
        status: bookedCount >= effectiveCapacity ? 'booked' : 'available',
      };
    });

    result.push({
      serviceItemId: savedService.id,
      name: service.name,
      duration: savedService.duration,
      finalPrice: savedService.finalPrice,
      slots: slotsWithStatus,
    });
  }

  return result;
};

export const PackagesServices = {
  createPackagesIntoDB,
  getAllPackagesFromDB,
  getAllPackagesByVendorFromDB,
  getPackagesByIdFromDB,
  updatePackagesIntoDB,
  deletePackagesFromDB,
  updatePackagesStatusIntoDB,
  updatePackagesHighlightStatusIntoDB,
  getAvailabilityFromDB,
};
