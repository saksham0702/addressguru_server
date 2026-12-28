import Payment from "./payment.schema.js";
import Plan from "../../model/plansSchema.js";
import BusinessListing from "../../model/businessListingSchema.js";
import Job from "../../model/jobsListingSchema.js";
import MarketplaceListing from "../../model/marketplaceListingSchema.js";
import PropertyListing from "../../model/propertiesListingSchema.js"; // NEW
import FlashDeal from "../flash-deal/flashDealSchema.js";
import FlashDealClaim from "../flash-deal/flashDealClaimSchema.js";
import {
  getClaimOrThrow,
  markClaimPurchased,
} from "../flash-deal/FlashDealService.js";

import {
  razorpayInstance,
  PAYMENT_CURRENCY,
  convertToSubunits,
  generateReceipt,
  verifyPaymentSignature,
} from "../../config/razorpay.config.js";
import User from "../../model/userSchema.js";
import { hasUserUsedFreeListing, isFreePlanDoc } from "../../utils/planAccess.js";

const MODEL_BY_PLAN_TYPE = {
  business: BusinessListing,
  job: Job,
  jobs: Job,
  marketplace: MarketplaceListing,
  property: PropertyListing,
  properties: PropertyListing,
};

const LISTING_MODELS_WITH_TYPE = [
  { type: "business", Model: BusinessListing },
  { type: "job", Model: Job },
  { type: "marketplace", Model: MarketplaceListing },
  { type: "property", Model: PropertyListing },
];

const normalizeListingDoc = (doc, listingType) => {
  if (!doc) return null;
  const displayName = doc.businessName || doc.title || doc.name || null;
  return {
    _id: doc._id,
    businessName: displayName,
    title: doc.title || null,
    name: doc.name || null,
    slug: doc.slug || null,
    listingType: listingType || null,
  };
};

const resolveListingInfo = async (listingId, preferredType = null) => {
  if (!listingId) return null;

  const normalizedType = preferredType
    ? String(preferredType).toLowerCase().trim()
    : null;
  const preferredModel = normalizedType
    ? MODEL_BY_PLAN_TYPE[normalizedType]
    : null;

  if (preferredModel) {
    const doc = await preferredModel
      .findById(listingId)
      .select("businessName title name slug")
      .lean();
    if (doc) {
      const canonicalType =
        LISTING_MODELS_WITH_TYPE.find((m) => m.Model === preferredModel)?.type ||
        normalizedType;
      return normalizeListingDoc(doc, canonicalType);
    }
  }

  for (const { type, Model } of LISTING_MODELS_WITH_TYPE) {
    if (Model === preferredModel) continue;
    const doc = await Model.findById(listingId)
      .select("businessName title name slug")
      .lean();
    if (doc) {
      return normalizeListingDoc(doc, type);
    }
  }

  return null;
};

const buildListingSnapshot = async (listingId, planType = null) => {
  const listingInfo = listingId
    ? await resolveListingInfo(listingId, planType)
    : null;
  if (listingInfo) {
    return {
      name: listingInfo.businessName,
      slug: listingInfo.slug,
      listingType: listingInfo.listingType,
    };
  }
  return {
    name: null,
    slug: null,
    listingType: planType || null,
  };
};

const isListingAlreadyPaid = async (listingId, planType = "business") => {
  if (!listingId) return false;
  const normalizedType = String(planType || "business").toLowerCase().trim();
  const Model = MODEL_BY_PLAN_TYPE[normalizedType] || BusinessListing;
  const doc = await Model.findById(listingId).select("planStatus").lean();
  return doc?.planStatus === "active";
};

const closeOtherActiveFlashDealsForListing = async (userId, listingId) => {
  if (!userId || !listingId) return;
  try {
    await FlashDealClaim.updateMany(
      { user: userId, listing: listingId, status: "active" },
      { $set: { status: "expired" } },
    );
  } catch (err) {
    console.warn("Could not close remaining flash deal claims:", err.message);
  }
};

const findReusableCreatedOrder = async ({
  userId,
  planId,
  listingId,
  amountInSubunits,
  flashDealClaimId = null,
}) => {
  const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000);
  const query = {
    user: userId,
    plan: planId,
    listing: listingId,
    amountInSubunits,
    status: "created",
    "razorpay.orderId": { $ne: null },
    createdAt: { $gte: thirtyMinsAgo },
  };
  if (flashDealClaimId) {
    query.flashDealClaim = flashDealClaimId;
  }
  const existing = await Payment.findOne(query).sort({ createdAt: -1 });
  if (!existing) return null;
  return {
    isFreePlan: false,
    order: {
      id: existing.razorpay.orderId,
      amount: existing.amountInSubunits,
      currency: existing.currency,
    },
    payment: existing,
  };
};

/*
|--------------------------------------------------------------------------
| HELPER: UPDATE LISTING ON PAYMENT (or free-plan assignment)
|--------------------------------------------------------------------------
| Takes the FULL plan document (not just its id) because we need
| plan.durationInDays and plan.price to compute the expiry + status.
| plan._id itself is only ever read here, never mutated.
*/

export const updateListingOnPayment = async (
  listingId,
  plan,
  planType,
  ModelOverride = null,
) => {
  if (!listingId || !plan) return null;

  const normalizedType = String(planType || plan?.planType || "").toLowerCase().trim();
  const model = ModelOverride || MODEL_BY_PLAN_TYPE[normalizedType];
  if (!model) {
    console.warn(
      `⚠️ Unknown planType "${planType}" — listing ${listingId} not updated`,
    );
    return null;
  }

  const now = new Date();
  let planExpiryDate = null;
  let planStatus = "active";

  if (plan.price === 0) {
    // Free plan — never expires
    planStatus = "free";
    planExpiryDate = null;
  } else if (!plan.durationInDays || plan.durationInDays <= 0) {
    // Paid plan with no duration set = lifetime/no expiry
    planStatus = "active";
    planExpiryDate = null;
  } else {
    planStatus = "active";
    planExpiryDate = new Date(
      now.getTime() + plan.durationInDays * 24 * 60 * 60 * 1000,
    );
  }

  try {
    const existingListing = await model.findById(listingId);
    const newStatus = existingListing?.status === "approved" ? "approved" : "pending";

    const updated = await model.findByIdAndUpdate(
      listingId,
      {
        plan: plan._id, // unchanged — plan reference is never disturbed
        isPublished: true,
        status: newStatus,
        planStartedAt: now,
        planExpiryDate,
        planStatus,
      },
      { new: true },
    );
    console.log(
      `✅ Listing ${listingId} (${planType}) updated — status: ${planStatus}, expires: ${planExpiryDate}`,
    );
    return updated;
  } catch (err) {
    console.warn(`❌ Failed to update listing ${listingId}:`, err.message);
    return null;
  }
};

/*
|--------------------------------------------------------------------------
| CREATE ORDER
|--------------------------------------------------------------------------
*/

export const createOrderService = async ({
  userId,
  planId,
  listingId = null,
}) => {
  if (!listingId) {
    throw new Error("Listing ID is required");
  }
  const plan = await Plan.findById(planId);

  if (!plan) {
    throw new Error("Plan not found");
  }

  // Get user's roles from DB
  const user = await User.findById(userId).select("roles").lean();

  const userRoles = Array.isArray(user?.roles) ? user.roles : [];

  // Roles 2 and 3 get the first plan free
  const isFreeAccessRole = userRoles.some((role) =>
    [2, 3].includes(Number(role)),
  );

  // Check whether this is the first plan
  let isFirstPlan = false;

  if (isFreeAccessRole) {
    const firstPlan = await Plan.findOne({
      planType: plan.planType,
    })
      .sort({ displayOrder: 1 })
      .select("_id")
      .lean();

    isFirstPlan = firstPlan?._id?.toString() === plan._id.toString();
  }

  // Role 2/3 + first plan = free
  const isRoleBasedFreePlan = isFreeAccessRole && isFirstPlan;

  const listingSnapshot = await buildListingSnapshot(listingId, plan.planType);

  /*
   * FREE PLAN
   */
  if (isFreePlanDoc(plan) || isRoleBasedFreePlan) {
    if (!isRoleBasedFreePlan) {
      const alreadyUsedFree = await hasUserUsedFreeListing({
        userId,
        planType: plan.planType,
        excludeListingId: listingId,
      });
      if (alreadyUsedFree) {
        const err = new Error(
          "You have already used your 1 free listing. Please choose a paid plan to publish this listing.",
        );
        err.statusCode = 403;
        throw err;
      }
    }

    const freePlan = plan.toObject();

    // Make it free only for this transaction
    freePlan.price = 0;
    freePlan.actualPrice = plan.price;
    freePlan.discountPercentage =
      plan.price > 0 ? 100 : plan.discountPercentage || 0;

    const payment = await Payment.create({
      user: userId,
      plan: plan._id,
      listing: listingId,
      listingSnapshot,

      planSnapshot: {
        name: plan.name,
        slug: plan.slug,
        price: 0,
        actualPrice: plan.price,
        discountPercentage: plan.price > 0 ? 100 : plan.discountPercentage || 0,
        durationInDays: plan.durationInDays,
        billingCycle: plan.billingCycle,
        features: plan.features,
      },

      amount: 0,
      amountInSubunits: 0,
      currency: PAYMENT_CURRENCY,

      status: "captured",
      paidAt: new Date(),

      notes: {
        planType: plan.planType,
        isFreePlan: true,
      },
    });

    if (listingId) {
      await updateListingOnPayment(listingId, freePlan, plan.planType);
    }

    return {
      isFreePlan: true,
      payment,
      order: null,
    };
  }

  /*
   * PAID PLAN
   */
  const amountInSubunits = convertToSubunits(plan.price);
  const reusable = await findReusableCreatedOrder({
    userId,
    planId: plan._id,
    listingId,
    amountInSubunits,
  });
  if (reusable) return reusable;

  // Cancel any old uncompleted 'created' payments for this user+listing
  // so we never leave stale pending orders when switching plans
  try {
    const cleanFilter = {
      user: userId,
      status: "created",
      $or: [
        { listing: listingId },
        { listing: null },
        { listing: { $exists: false } },
      ],
    };
    await Payment.updateMany(
      cleanFilter,
      {
        $set: {
          status: "cancelled",
          "notes.failureReason": "superseded_by_new_order",
        },
      },
    );
  } catch (cleanErr) {
    console.warn("Could not clean old created payments:", cleanErr.message);
  }

  const receipt = generateReceipt();

  const order = await razorpayInstance.orders.create({
    amount: amountInSubunits,
    currency: PAYMENT_CURRENCY,
    receipt,
    notes: {
      userId: userId.toString(),
      planId: plan._id.toString(),
      planName: plan.name,
    },
  });
  console.log("order", order);

  const payment = await Payment.create({
    user: userId,
    plan: plan._id,
    listing: listingId,
    listingSnapshot,

    planSnapshot: {
      name: plan.name,
      slug: plan.slug,
      price: plan.price,
      actualPrice: plan.actualPrice,
      discountPercentage: plan.discountPercentage,
      durationInDays: plan.durationInDays,
      billingCycle: plan.billingCycle,
      features: plan.features,
    },

    amount: plan.price,
    amountInSubunits,
    currency: PAYMENT_CURRENCY,

    receipt,

    razorpay: {
      orderId: order.id,
    },

    notes: {
      planType: plan.planType,
    },
  });

  return {
    isFreePlan: false,
    order,
    payment,
  };
};

/*
|--------------------------------------------------------------------------
| VERIFY PAYMENT (frontend signature check — temporary until webhook live)
|--------------------------------------------------------------------------
*/

export const verifyPaymentService = async ({
  orderId,
  paymentId,
  signature,
}) => {
  if (!orderId || !paymentId || !signature) {
    throw new Error("Invalid payment verification request");
  }

  const isValid = verifyPaymentSignature({ orderId, paymentId, signature });
  if (!isValid) throw new Error("Invalid payment signature");

  const payment = await Payment.findOne({ "razorpay.orderId": orderId });
  if (!payment) throw new Error("Payment not found");

  if (payment.status === "captured") {
    return { payment, listing: null };
  }

  payment.razorpay.paymentId = paymentId;
  payment.razorpay.signature = signature;
  payment.status = "captured";
  payment.paidAt = new Date();
  await payment.save();

  let listing = null;
  if (payment.listing && payment.plan) {
    const plan = await Plan.findById(payment.plan); // need durationInDays/price, not just the id
    listing = await updateListingOnPayment(
      payment.listing,
      plan,
      payment.notes?.planType || plan?.planType || "business",
    );
  }

  // Mark the flash deal claim as purchased so it cannot be reused
  if (payment.flashDealClaim) {
    await markClaimPurchased(payment.flashDealClaim);
  }

  // Close any other active flash deal claims for this paid listing
  if (payment.amount > 0 && payment.listing) {
    await closeOtherActiveFlashDealsForListing(payment.user, payment.listing);
  }

  return { payment, listing };
};

/*
|--------------------------------------------------------------------------
| HANDLE WEBHOOK — real source of truth
|--------------------------------------------------------------------------
*/

export const handleWebhookService = async (webhookBody) => {
  const { event, payload } = webhookBody;

  if (event === "payment.captured") {
    const paymentEntity = payload.payment.entity;
    const payment = await Payment.findOne({
      "razorpay.orderId": paymentEntity.order_id,
    });
    if (!payment) return;
    if (payment.status === "captured") return;

    payment.status = "captured";
    payment.paidAt = new Date();
    payment.webhookEvent = event;
    payment.razorpay.paymentId = paymentEntity.id;
    payment.razorpay.method = paymentEntity.method || null;
    payment.razorpay.email = paymentEntity.email || null;
    payment.razorpay.contact = paymentEntity.contact || null;
    payment.razorpay.international = paymentEntity.international || false;
    await payment.save();

    if (payment.listing && payment.plan) {
      const plan = await Plan.findById(payment.plan);
      await updateListingOnPayment(
        payment.listing,
        plan,
        payment.notes?.planType || plan?.planType || "business",
      );
    }

    // Mark flash deal claim as purchased (webhook path)
    if (payment.flashDealClaim) {
      await markClaimPurchased(payment.flashDealClaim);
    }

    // Close any other active flash deal claims for this paid listing
    if (payment.amount > 0 && payment.listing) {
      await closeOtherActiveFlashDealsForListing(payment.user, payment.listing);
    }
  }

  if (event === "payment.failed") {
    const paymentEntity = payload.payment.entity;
    const payment = await Payment.findOne({
      "razorpay.orderId": paymentEntity.order_id,
    });
    if (!payment) return;

    payment.status = "failed";
    payment.failedAt = new Date();
    payment.webhookEvent = event;
    payment.failureReason = paymentEntity.error_description || "Payment failed";
    payment.razorpay.paymentId = paymentEntity.id;
    await payment.save();
  }
};

// getAllPaymentsService unchanged — keep yours as-is
export const getAllPaymentsService = async ({
  userId,
  isAdmin,
  page = 1,
  limit = 10,
  status,
  search,
  minAmount,
}) => {
  const skip = (page - 1) * limit;
  const filter = {};
  if (!isAdmin) filter.user = userId;
  if (status && status !== "all") filter.status = status;
  if (minAmount) filter.amount = { $gt: parseFloat(minAmount) };
  if (search) {
    const regex = new RegExp(search, "i");
    const orFilters = [
      { "razorpay.orderId": regex },
      { "razorpay.paymentId": regex },
      { "planSnapshot.name": regex },
      { "listingSnapshot.name": regex },
      { receipt: regex },
    ];
    if (isAdmin) {
      const matchedUsers = await User.find({
        $or: [{ name: regex }, { email: regex }],
      })
        .select("_id")
        .lean();
      if (matchedUsers.length > 0) {
        orFilters.push({ user: { $in: matchedUsers.map((u) => u._id) } });
      }
    }
    filter.$or = orFilters;
  }

  const [rawPayments, total] = await Promise.all([
    Payment.find(filter)
      .populate("user", "name email")
      .populate("plan", "name planType")
      .populate("flashDealClaim", "listing planType")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Payment.countDocuments(filter),
  ]);

  const payments = await Promise.all(
    rawPayments.map(async (p) => {
      const effectiveListingId = p.listing || p.flashDealClaim?.listing || null;
      const preferredType =
        p.notes?.planType ||
        p.listingSnapshot?.listingType ||
        p.plan?.planType ||
        p.flashDealClaim?.planType ||
        null;

      let resolvedListing = effectiveListingId
        ? await resolveListingInfo(effectiveListingId, preferredType)
        : null;

      if (!resolvedListing && p.listingSnapshot?.name) {
        resolvedListing = {
          _id: effectiveListingId || null,
          businessName: p.listingSnapshot.name,
          slug: p.listingSnapshot.slug || null,
          listingType: p.listingSnapshot.listingType || preferredType,
        };
      }

      return {
        ...p,
        listing: resolvedListing,
        listingType:
          resolvedListing?.listingType ||
          p.listingSnapshot?.listingType ||
          preferredType ||
          null,
      };
    }),
  );

  return {
    payments,
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

/*
|--------------------------------------------------------------------------
| CREATE FLASH-DEAL ORDER
|--------------------------------------------------------------------------
| Same shape as createOrderService, but the price comes from the deal,
| not the plan, and it locks the claim to prevent double-spend / re-use.
*/
export const createFlashDealOrderService = async ({
  userId,
  claimId,
  listingId = null,
}) => {
  const claim = await getClaimOrThrow(userId, claimId); // throws if expired/used
  const deal = claim.deal;
  const plan = deal.basePlan;

  if (!deal.isActive) throw new Error("This deal is no longer available");

  const finalListingId = listingId || claim.listing;
  if (!finalListingId) {
    throw new Error("Listing ID is required to purchase a flash deal");
  }
  const effectivePlanType = claim.planType || plan.planType;
  if (await isListingAlreadyPaid(finalListingId, effectivePlanType)) {
    throw new Error("This listing already has an active paid plan.");
  }
  const listingSnapshot = await buildListingSnapshot(
    finalListingId,
    effectivePlanType,
  );

  /* FREE FLASH DEAL (dealPrice === 0) */
  if (deal.dealPrice === 0) {
    const payment = await Payment.create({
      user: userId,
      plan: plan._id,
      listing: finalListingId,
      listingSnapshot,
      flashDealClaim: claim._id,
      planSnapshot: {
        name: `${deal.name} — ${plan.name}`,
        slug: plan.slug,
        price: 0,
        actualPrice: plan.price,
        discountPercentage: 100,
        durationInDays: plan.durationInDays,
        billingCycle: plan.billingCycle,
        features: plan.features,
      },
      amount: 0,
      amountInSubunits: 0,
      currency: deal.currency || PAYMENT_CURRENCY,
      status: "captured",
      paidAt: new Date(),
      notes: { planType: plan.planType, isFlashDeal: true },
    });

    if (finalListingId) {
      await updateListingOnPayment(finalListingId, plan, plan.planType);
    }
    await markClaimPurchased(claim._id);

    return { isFreePlan: true, payment, order: null };
  }

  /* PAID FLASH DEAL */
  const amountInSubunits = convertToSubunits(deal.dealPrice);
  const reusable = await findReusableCreatedOrder({
    userId,
    planId: plan._id,
    listingId: finalListingId,
    amountInSubunits,
    flashDealClaimId: claim._id,
  });
  if (reusable) return reusable;

  try {
    await Payment.updateMany(
      {
        user: userId,
        status: "created",
        $or: [
          { flashDealClaim: claim._id },
          { listing: finalListingId },
        ],
      },
      {
        $set: {
          status: "cancelled",
          "notes.failureReason": "superseded_by_new_order",
        },
      },
    );
  } catch (cleanErr) {
    console.warn("Could not clean old flash deal created payments:", cleanErr.message);
  }

  const receipt = generateReceipt();

  const order = await razorpayInstance.orders.create({
    amount: amountInSubunits,
    currency: PAYMENT_CURRENCY,
    receipt,
    notes: {
      userId: userId.toString(),
      planId: plan._id.toString(),
      flashDealClaimId: claim._id.toString(),
    },
  });

  const discountPercentage =
    plan.price > 0
      ? Math.round(((plan.price - deal.dealPrice) / plan.price) * 100)
      : 0;

  const payment = await Payment.create({
    user: userId,
    plan: plan._id,
    listing: finalListingId,
    listingSnapshot,
    flashDealClaim: claim._id,
    planSnapshot: {
      name: `${deal.name} — ${plan.name}`,
      slug: plan.slug,
      price: deal.dealPrice,
      actualPrice: plan.price,
      discountPercentage,
      durationInDays: plan.durationInDays,
      billingCycle: plan.billingCycle,
      features: plan.features,
    },
    amount: deal.dealPrice,
    amountInSubunits,
    currency: PAYMENT_CURRENCY,
    receipt,
    razorpay: { orderId: order.id },
    notes: { planType: plan.planType, isFlashDeal: true },
  });

  return { isFreePlan: false, order, payment };
};
