import Plan from "../model/plansSchema.js";
import BusinessListing from "../model/businessListingSchema.js";
import MarketplaceListing from "../model/marketplaceListingSchema.js";
import PropertyListing from "../model/propertiesListingSchema.js";
import JobListing from "../model/jobsListingSchema.js";
import { successData, errorData } from "../services/helper.js";
import User from "../model/userSchema.js";
import mongoose from "mongoose";
// import { createPaymentRecord } from "../modules/payment/payment.service.js";

import slugify from "slugify";
import { createOrderService } from "../modules/payment/payment.service.js";

// ─── GET ALL ACTIVE PLANS ──────────────────────────────────────────────────

export const getAllPlans = async (req, res) => {
  try {
    const { planType } = req.query;

    const filter = { isDeleted: { $ne: true } };
    if (planType) {
      const pt = String(planType).toLowerCase().trim();
      if (pt === "job" || pt === "jobs") {
        filter.planType = { $in: ["job", "jobs"] };
      } else if (pt === "property" || pt === "properties") {
        filter.planType = { $in: ["property", "properties"] };
      } else {
        filter.planType = pt;
      }
    }

    const plans = await Plan.find(filter)
      .select(
        "name planType slug tagline displayOrder durationInDays planCode currency price actualPrice discountPercentage billingCycle tableFeatures theme ctaLabel isHighlighted isActive",
      )
      .sort({ displayOrder: 1, createdAt: 1 })
      .lean();

    if (!plans.length) {
      return successData(res, 200, true, "No plans found", { plans: [] });
    }

    /*
     * Only modify pricing when there is an authenticated user.
     *
     * optionalAuth gives us:
     * req.user = { id: "..." }
     *
     * The actual roles are stored in User.roles, so fetch them
     * from MongoDB here instead of expecting them in the JWT.
     */
    let userRoles = [];

    if (req.user?.id) {
      const user = await User.findById(req.user.id).select("roles").lean();

      userRoles = Array.isArray(user?.roles) ? user.roles : [];
    }

    console.log("Plans user:", req.user);
    console.log("Plans user roles:", userRoles);

    /*
     * Roles:
     * 1 = admin
     * 2 = editor
     * 3 = agent
     *
     * These roles get the FIRST plan for free.
     */
    const isFreeAccessRole = userRoles.some((role) =>
      [1, 2, 3].includes(Number(role)),
    );

    if (userRoles.some((role) => [2, 3].includes(Number(role))) && plans[0]) {
      plans[0] = {
        ...plans[0],
        price: 0,
        actualPrice: plans[0].price,
        discountPercentage: plans[0].price > 0 ? 100 : 0,
      };
    }

    let visiblePlans = plans;

    // For regular users who already have >= 1 listing, hide the free plan (only show paid plans)
    if (req.user?.id && !isFreeAccessRole) {
      const pt = planType ? String(planType).toLowerCase().trim() : "";
      const baseQuery = { createdBy: req.user.id, isDeleted: { $ne: true } };
      let existingCount = 0;

      if (pt === "business") {
        existingCount = await BusinessListing.countDocuments(baseQuery);
      } else if (pt === "marketplace") {
        existingCount = await MarketplaceListing.countDocuments(baseQuery);
      } else if (pt === "property" || pt === "properties") {
        existingCount = await PropertyListing.countDocuments(baseQuery);
      } else if (pt === "job" || pt === "jobs") {
        existingCount = await JobListing.countDocuments(baseQuery);
      } else {
        const counts = await Promise.all([
          BusinessListing.countDocuments(baseQuery),
          MarketplaceListing.countDocuments(baseQuery),
          PropertyListing.countDocuments(baseQuery),
          JobListing.countDocuments(baseQuery),
        ]);
        existingCount = counts.reduce((sum, n) => sum + n, 0);
      }

      if (existingCount >= 1) {
        visiblePlans = plans.filter(
          (p) =>
            Number(p.price) > 0 &&
            !String(p.slug || "").toLowerCase().includes("free"),
        );
      }
    }

    return successData(res, 200, true, "Plans fetched successfully", {
      plans: visiblePlans,
    });
  } catch (error) {
    console.warn("Get all plans error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── GET SINGLE PLAN BY SLUG (public) ────────────────────────────────────────
export const getPlanBySlug = async (req, res) => {
  try {
    const { slug } = req.params;
    if (!slug) return errorData(res, 400, false, "Plan slug is required");

    const plan = await Plan.findOne({
      slug,
      isActive: true,
      isDeleted: false,
    }).lean();

    if (!plan) return errorData(res, 404, false, "Plan not found");

    return successData(res, 200, true, "Plan fetched successfully", { plan });
  } catch (error) {
    console.warn("Get plan by slug error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── GET SINGLE PLAN BY ID (public / internal) ───────────────────────────────
export const getPlanById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return errorData(res, 400, false, "Plan id is required");

    const plan = await Plan.findOne({
      _id: id,
      isDeleted: false,
    }).lean();

    if (!plan) return errorData(res, 404, false, "Plan not found");

    return successData(res, 200, true, "Plan fetched successfully", { plan });
  } catch (error) {
    console.warn("Get plan by id error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── CREATE PLAN (admin) ──────────────────────────────────────────────────────
export const createPlan = async (req, res) => {
  try {
    const {
      name,
      tagline,
      planType,
      displayOrder,
      price, // FIX: was missing
      actualPrice, // NEW
      billingCycle, // FIX: was missing
      features, // FIX: was missing
      tableFeatures, // NEW: comparison table features
      theme,
      ctaLabel,
      isHighlighted,
      planCode,
      currency,
      durationInDays,
    } = req.body;

    if (!name) return errorData(res, 400, false, "Plan name is required");
    if (!planCode) return errorData(res, 400, false, "Plan code is required");
    if (price === undefined || price === null)
      return errorData(res, 400, false, "Plan price is required");

    if (
      actualPrice !== undefined &&
      actualPrice !== null &&
      actualPrice < price
    ) {
      return errorData(
        res,
        400,
        false,
        "Actual price cannot be lower than the discounted price",
      );
    }

    const targetPlanType = planType || "business";
    const existing = await Plan.findOne({
      name: name.trim(),
      planType: targetPlanType,
      isDeleted: false,
    });
    if (existing) {
      return errorData(
        res,
        400,
        false,
        `A ${targetPlanType} plan with this name already exists`,
      );
    }

    const baseSlug = slugify(name, { lower: true, strict: true });
    let slug = targetPlanType === "business" ? baseSlug : `${baseSlug}-${targetPlanType}`;
    let slugSuffix = 1;
    while (await Plan.findOne({ slug })) {
      slug = `${baseSlug}-${targetPlanType}-${slugSuffix}`;
      slugSuffix++;
    }

    const plan = await Plan.create({
      name: name.trim(),
      slug,
      tagline: tagline || null,
      planType: targetPlanType,
      displayOrder: displayOrder ?? 0,
      price,
      actualPrice: actualPrice ?? null,
      billingCycle: billingCycle || "year",
      features: Array.isArray(features) ? features : [],
      tableFeatures: Array.isArray(tableFeatures) ? tableFeatures : [],
      theme: theme || "default",
      ctaLabel: ctaLabel || "Get Started",
      isHighlighted: isHighlighted ?? false,
      planCode: planCode.toUpperCase().trim(),
      currency: currency || "AED",
      durationInDays: durationInDays || 0,
    });

    return successData(res, 201, true, "Plan created successfully", {
      id: plan._id,
      slug: plan.slug,
    });
  } catch (error) {
    console.warn("Create plan error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── UPDATE PLAN (admin) ──────────────────────────────────────────────────────
export const updatePlan = async (req, res) => {
  try {
    const { id } = req.params;
    const plan = await Plan.findOne({ _id: id, isDeleted: false });
    if (!plan) return errorData(res, 404, false, "Plan not found");

    const allowedFields = [
      "name",
      "tagline",
      "displayOrder",
      "price",
      "actualPrice", // NEW
      "billingCycle",
      "features",
      "tableFeatures", // NEW: comparison table features
      "theme",
      "ctaLabel",
      "isHighlighted",
      "isActive",
      "planCode",
      "currency",
      "planType",
      "durationInDays",
    ];

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) plan[field] = req.body[field];
    }

    if (req.body.tableFeatures !== undefined) {
      plan.markModified("tableFeatures");
    }

    if (req.body.name && req.body.name !== plan.name) {
      const targetPlanType = plan.planType || "business";
      const baseSlug = slugify(req.body.name, { lower: true, strict: true });
      let slug = targetPlanType === "business" ? baseSlug : `${baseSlug}-${targetPlanType}`;
      let slugSuffix = 1;
      while (await Plan.findOne({ slug, _id: { $ne: plan._id } })) {
        slug = `${baseSlug}-${targetPlanType}-${slugSuffix}`;
        slugSuffix++;
      }
      plan.slug = slug;
    }

    await plan.save();

    return successData(res, 200, true, "Plan updated successfully", {
      id: plan._id,
      slug: plan.slug,
    });
  } catch (error) {
    console.warn("Update plan error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ...deletePlan, seedDefaultPlans — unchanged, keep as-is...

// ─── UPGRADE PLAN ───────────────────────────────────────────────────────────
export const upgradePlan = async (req, res) => {
  try {
    const { type, listing_id, plan_id } = req.body;
    if (!type || !listing_id || !plan_id) {
      return errorData(res, 400, false, "Missing required fields");
    }

    const plan = await Plan.findById(plan_id);
    if (!plan) return errorData(res, 404, false, "Plan not found");

    const normalizedType = type.toString().toUpperCase().trim();
    let Model;
    if (normalizedType === "BUSINESS") Model = BusinessListing;
    else if (normalizedType === "MARKETPLACE") Model = MarketplaceListing;
    else if (normalizedType === "PROPERTIES" || normalizedType === "PROPERTY")
      Model = PropertyListing;
    else if (normalizedType === "JOBS" || normalizedType === "JOB")
      Model = JobListing;
    else return errorData(res, 400, false, "Invalid listing type");

    const isObjectId = mongoose.isValidObjectId(listing_id);
    const listing = isObjectId
      ? await Model.findById(listing_id)
      : await Model.findOne({ slug: listing_id });
    if (!listing) return errorData(res, 404, false, "Listing not found");

    const targetListingId = listing._id;

    // Extract user ID safely across various JWT payload formats
    const userId = req.user?.id || req.user?._id || req.user;
    if (!userId) {
      return errorData(res, 401, false, "Invalid user authentication");
    }

    // Fetch user roles from DB
    const userDoc = await User.findById(userId).select("roles role").lean();
    const userRoles = Array.isArray(userDoc?.roles)
      ? userDoc.roles
      : userDoc?.role
        ? [userDoc.role]
        : Array.isArray(req.user?.roles)
          ? req.user.roles
          : req.user?.role
            ? [req.user.role]
            : [];

    const isAdmin = userRoles.map(Number).includes(1);

    // If NOT admin, verify ownership
    if (
      !isAdmin &&
      listing.createdBy &&
      listing.createdBy.toString() !== userId.toString()
    ) {
      return errorData(res, 403, false, "Unauthorized");
    }

    // ADMIN OVERRIDE — Direct Plan Assignment without payment ONLY IF explicitly requested from Admin Panel (isAdmin prop true in Admin UI)
    const isExplicitAdminOverride = Boolean(
      req.body.admin_override === true || req.body.admin_override === "true"
    );

    if (isAdmin && isExplicitAdminOverride) {
      await Model.findByIdAndUpdate(
        targetListingId,
        {
          plan: plan._id,
          isPublished: true,
          planStartedAt: new Date(),
          planExpiryDate: null,
          planStatus: "admin_assigned",
        },
        { new: true, runValidators: false },
      );

      return successData(res, 200, true, "Plan updated by Admin successfully", {
        free_plan: true,
        admin_override: true,
      });
    }

    // FREE PLAN FLOW
    if (plan.price === 0) {
      await Model.findByIdAndUpdate(
        targetListingId,
        {
          plan: plan._id,
          isPublished: true,
          planStartedAt: new Date(),
          planExpiryDate: null,
          planStatus: "free",
        },
        { new: true, runValidators: false },
      );

      return successData(res, 200, true, "Plan upgraded successfully", {
        free_plan: true,
      });
    }

    /* PAID PLAN — Initiate Razorpay Order */
    const { order, payment } = await createOrderService({
      userId,
      planId: plan._id,
      listingId: listing._id,
    });

    return successData(res, 200, true, "Payment initiated", {
      free_plan: false,
      payment_id: payment._id,
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key: process.env.RAZORPAY_KEY_ID,
    });
  } catch (error) {
    console.error("upgradePlan error details:", error);
    return errorData(res, 500, false, error.message || "Upgrade failed");
  }
};
// ─── SOFT DELETE PLAN (admin) ─────────────────────────────────────────────────
export const deletePlan = async (req, res) => {
  try {
    const { id } = req.params;

    const plan = await Plan.findOne({ _id: id, isDeleted: false });
    if (!plan) return errorData(res, 404, false, "Plan not found");

    plan.isDeleted = true;
    plan.isActive = false;
    // Release the unique slug so future plans can use the name
    plan.slug = `${plan.slug}-deleted-${Date.now()}`;
    await plan.save();

    return successData(res, 200, true, "Plan deleted successfully", {
      id: plan._id,
    });
  } catch (error) {
    console.warn("Delete plan error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── SEED DEFAULT UAE PLANS (admin / one-time setup) ─────────────────────────
export const seedDefaultPlans = async (req, res) => {
  try {
    const existing = await Plan.countDocuments({ isDeleted: false });
    if (existing > 0)
      return errorData(
        res,
        400,
        false,
        "Plans already exist. Use update endpoints to modify them.",
      );

    const defaultPlans = [
      {
        name: "Free Plan",
        slug: "free",
        tagline: null,
        displayOrder: 1,
        price: 0,
        billingCycle: "year",
        theme: "default",
        ctaLabel: "Get Started",
        isHighlighted: false,
        tableFeatures: [
          { key: "websiteLinkDisplay", label: "Website Link Display", value: false },
          { key: "socialMediaLinks", label: "Social Media Links", value: false },
          { key: "businessListing", label: "Business Listing", value: "1" },
          { key: "verifiedBadge", label: "Verified Badge", value: false },
          { key: "ranking", label: "Ranking", value: "Standard" },
          { key: "similarBusinessRecommendation", label: "Similar Business Recommendation", value: false },
          { key: "homepageBannerAds", label: "Homepage Banner Ads", value: false },
          { key: "listingApproval", label: "Listing Approval", value: "Standard" },
          { key: "leadNotifications", label: "Lead Notifications", value: false },
        ],
      },
      {
        name: "Starter Plan",
        slug: "starter",
        tagline: null,
        displayOrder: 2,
        price: 299,
        billingCycle: "year",
        theme: "blue",
        ctaLabel: "Get Listed",
        isHighlighted: false,
        features: [
          "Website Link Included",
          "300 Words Description",
          "3 Business Images",
          "Verified Badge",
          "Priority Listing",
        ],
        limits: { descriptionWords: 300, businessImages: 3 },
        flags: {
          websiteLinkAllowed: true,
          imagesGalleryAllowed: true,
          seoOptimised: false,
          socialMediaLinks: false,
          leadEnquiryForm: false,
          performanceInsights: false,
          verifiedBadge: true,
          highlightBadge: false,
          featuredInMainCities: false,
          topOfSearchResults: false,
          monthlyOptimisation: false,
          dedicatedSupport: false,
          priorityListing: true,
          videoLinkAllowed: false,
        },
      },
      {
        name: "Growth Plan",
        slug: "growth",
        tagline: "Most Popular",
        displayOrder: 3,
        price: 549,
        billingCycle: "year",
        theme: "green",
        ctaLabel: "Get Listed",
        isHighlighted: true,
        features: [
          "SEO Optimised",
          "6 Business Images",
          "Social Media Links",
          "Lead Enquiry Form",
          "Performance Insights",
        ],
        limits: { descriptionWords: 600, businessImages: 6 },
        flags: {
          websiteLinkAllowed: true,
          imagesGalleryAllowed: true,
          seoOptimised: true,
          socialMediaLinks: true,
          leadEnquiryForm: true,
          performanceInsights: true,
          verifiedBadge: true,
          highlightBadge: false,
          featuredInMainCities: false,
          topOfSearchResults: false,
          monthlyOptimisation: false,
          dedicatedSupport: false,
          priorityListing: true,
          videoLinkAllowed: true,
        },
      },
      {
        name: "Featured Plan",
        slug: "featured",
        tagline: "Best Visibility",
        displayOrder: 4,
        price: 749,
        billingCycle: "year",
        theme: "gold",
        ctaLabel: "Get Featured",
        isHighlighted: false,
        features: [
          "Featured in Main Cities",
          "Top of Search Results",
          "Highlight Badge",
          "Monthly Optimisation",
          "Dedicated Support",
        ],
        limits: { descriptionWords: 1000, businessImages: 10 },
        flags: {
          websiteLinkAllowed: true,
          imagesGalleryAllowed: true,
          seoOptimised: true,
          socialMediaLinks: true,
          leadEnquiryForm: true,
          performanceInsights: true,
          verifiedBadge: true,
          highlightBadge: true,
          featuredInMainCities: true,
          topOfSearchResults: true,
          monthlyOptimisation: true,
          dedicatedSupport: true,
          priorityListing: true,
          videoLinkAllowed: true,
        },
      },
    ];

    await Plan.insertMany(defaultPlans);

    return successData(
      res,
      201,
      true,
      "Default UAE plans seeded successfully",
      { count: defaultPlans.length },
    );
  } catch (error) {
    console.warn("Seed plans error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── UPGRADE PLAN (simulated payment endpoint) ────────────────────────────────
// export const upgradePlan = async (req, res) => {
//   try {
//     const { type, listing_id, plan_id } = req.body;

//     if (!type || !listing_id || !plan_id) {
//       return errorData(res, 400, false, "Missing required fields");
//     }

//     const plan = await Plan.findById(plan_id);

//     if (!plan) {
//       return errorData(res, 404, false, "Plan not found");
//     }

//     let Model;

//     if (type === "BUSINESS") {
//       Model = BusinessListing;
//     } else if (type === "MARKETPLACE") {
//       Model = MarketplaceListing;
//     } else if (type === "PROPERTIES") {
//       Model = PropertyListing;
//     } else if (type === "JOBS") {
//       Model = JobListing;
//     } else {
//       return errorData(res, 400, false, "Invalid listing type");
//     }

//     const listing = await Model.findById(listing_id);

//     if (!listing) {
//       return errorData(res, 404, false, "Listing not found");
//     }

//     if (listing.createdBy.toString() !== req.user.id.toString()) {
//       return errorData(res, 403, false, "Unauthorized");
//     }

//     /*
//     |--------------------------------------------------------------------------
//     | FREE PLAN
//     |--------------------------------------------------------------------------
//     */

//     if (plan.price === 0) {
//       listing.plan = plan._id;

//       listing.isPublished = true;

//       listing.publishedAt = new Date();

//       await listing.save();

//       return successData(res, 200, true, "Plan upgraded successfully", {
//         free_plan: true,
//       });
//     }

//     /*
//     |--------------------------------------------------------------------------
//     | PAID PLAN
//     |--------------------------------------------------------------------------
//     */

//     const { order, payment } = await createOrderService({
//       userId: req.user.id,

//       planId: plan._id,

//       listingId: listing._id,
//     });

//     return successData(res, 200, true, "Payment initiated", {
//       free_plan: false,

//       payment_id: payment._id,

//       order_id: order.id,

//       amount: order.amount,

//       currency: order.currency,

//       key: process.env.RAZORPAY_KEY_ID,
//     });
//   } catch (error) {
//     console.log(error);

//     return errorData(res, 500, false, "Upgrade failed");
//   }
// };
