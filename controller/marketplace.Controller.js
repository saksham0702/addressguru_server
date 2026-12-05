import mongoose from "mongoose";
import { autoGenerateSeo } from "../utils/seoGenerator.js";
import MarketplaceListing from "../model/marketplaceListingSchema.js";
import AdditionalField from "../model/additionalFieldSchema.js";
import Category from "../model/categoriesSchema.js";
import SubCategory from "../model/subCategoriesSchema.js";
import User from "../model/userSchema.js";
import City from "../model/CitiesSchema.js";
import slugify from "slugify";
import { successData, errorData } from "../services/helper.js";
import googleIndexingService from "../services/googleIndexing.service.js";
import { APP_BASE_URL } from "../services/constant.js";
import { sendPushNotification } from "../services/notification.service.js";
import { sendTextMessage, sendMediaMessage } from "../modules/whatsapp/services/whatsappMessage.js";
import {
  buildCaseInsensitiveExactRegex,
  buildFormUpdatedMeta,
  generateUniqueSlug,
  handleListingControllerError,
  resolveActorMeta,
  sendStructuredError,
} from "../utils/listingFormHelper.js";

// ─── Helper: validate additional fields ──────────────────────────────────────
const validateAdditionalFields = async (additionalFields = []) => {
  if (!additionalFields.length) return { errors: [], validated: [] };

  const fieldIds = additionalFields.map((f) => f.field_id);
  const fieldDocs = await AdditionalField.find({
    _id: { $in: fieldIds },
    is_active: true,
    is_deleted: false,
  });

  const fieldMap = Object.fromEntries(
    fieldDocs.map((f) => [f._id.toString(), f]),
  );

  const errors = [];
  const validated = [];

  for (const submitted of additionalFields) {
    const doc = fieldMap[submitted.field_id?.toString()];
    if (!doc) {
      errors.push(`Unknown or inactive field: ${submitted.field_id}`);
      continue;
    }
    const fieldErrors = doc.validateValue(submitted.value);
    if (fieldErrors.length) {
      errors.push(...fieldErrors);
      continue;
    }

    validated.push({
      field_id: doc._id,
      field_label: doc.field_label,
      field_type: doc.field_type,
      value: submitted.value ?? null,
    });
  }

  return { errors, validated };
};

// ─── POST /marketplace-listings ───────────────────────────────────────────────
export const createMarketplaceListing = async (req, res) => {
  console.log("req.user in marketplace", req.user);
  try {
    const {
      category_id,
      sub_category_id,
      title,
      description,
      condition,
      price_amount,
      price_type,
      price_currency = "AED",
      price_negotiable = false,
      price_fixed = false,
      price_free = false,
      additional_fields = [],
    } = req.body;

    const category = await Category.findOne({
      _id: category_id,
      isDeleted: false,
    });
    if (!category) return errorData(res, 404, false, "Category not found");

    if (sub_category_id) {
      const subCategory = await SubCategory.findOne({
        _id: sub_category_id,
        category: category_id,
        isDeleted: false,
      });
      if (!subCategory)
        return errorData(res, 404, false, "Sub-category not found");
    }

    let parsedAdditionalFields = additional_fields;
    if (typeof additional_fields === "string") {
      try {
        parsedAdditionalFields = JSON.parse(additional_fields);
      } catch {
        parsedAdditionalFields = [];
      }
    }

    const { errors, validated } = await validateAdditionalFields(
      parsedAdditionalFields,
    );
    if (errors.length)
      return errorData(res, 400, false, "Validation failed", { errors });

    const cleanTitle = String(title || "").trim();
    const existingListing = await MarketplaceListing.findOne({
      title: buildCaseInsensitiveExactRegex(cleanTitle),
      isDeleted: false,
    })
      .select("_id")
      .lean();
    if (existingListing) {
      return sendStructuredError(
        res,
        409,
        "Listing of this name already exists",
        { title: "Listing of this name already exists" },
      );
    }

    const slug = await generateUniqueSlug(
      MarketplaceListing,
      cleanTitle,
      null,
      "marketplace",
    );

    const listing = await MarketplaceListing.create({
      category: category_id,
      subCategory: sub_category_id || null,
      title: cleanTitle,
      description,
      condition,
      price: {
        amount: price_amount || null,
        currency: price_currency,
        isNegotiable: Boolean(price_negotiable),
        isFixed: Boolean(price_fixed),
        isFree: Boolean(price_free),
        priceType:
          price_type ||
          (price_free
            ? "free"
            : price_negotiable
              ? "contact_for_price"
              : price_amount != null
                ? "amount"
                : "contact_for_price"),
      },
      additionalFields: validated,
      slug,
      stepCompleted: 1,
      isVerified: false,
      isPublished: false,
      isSold: false,
      createdBy: req.user?.id || null,
      seo: {
        title: req.body.seo_title?.trim() || title,
        description: req.body.seo_description?.trim() || null,
      },
    });

    // Update User statistics
    if (req.user?.id) {
      await User.findByIdAndUpdate(req.user.id, {
        $inc: {
          statistics_totalListings: 1,
          statistics_ProductListings: 1,
          statistics_marketPlaceListings: 1,
          statistics_activeListings: 1,
        },
      });
    }

    return successData(res, 201, true, "Listing created successfully", {
      id: listing._id,
      slug: listing.slug,
    });
  } catch (error) {
    return handleListingControllerError(
      res,
      error,
      "Create marketplace listing",
      {
        duplicateField: "title",
        duplicateMessage: "Listing of this name already exists",
      },
    );
  }
};

// ─── PUT /marketplace-listings/:slug/step/:step ───────────────────────────────
export const updateMarketplaceListingStep = async (req, res) => {
  try {
    const { slug, step } = req.params;

    const listing = await MarketplaceListing.findOne({
      slug,
      isDeleted: false,
    });
    if (!listing) return errorData(res, 404, false, "Listing not found");

    // ── Ownership check ──
    const actor = await resolveActorMeta(req.user);

    if (
      listing.createdBy &&
      req.user?.id &&
      listing.createdBy.toString() !== req.user.id.toString() &&
      !actor.isAdminOrEditor
    ) {
      return errorData(
        res,
        403,
        false,
        "Forbidden: you do not own this listing",
      );
    }

    switch (Number(step)) {
      /* ── STEP 1 – PRODUCT INFO ── */
      case 1: {
        const {
          category_id,
          sub_category_id,
          title,
          description,
          condition,
          price_amount,
          price_type,
          price_currency = "AED",
          price_negotiable,
          price_fixed,
          price_free,
          additional_fields = [],
        } = req.body;

        if (category_id) {
          const category = await Category.findOne({
            _id: category_id,
            isDeleted: false,
          });
          if (!category)
            return errorData(res, 404, false, "Category not found");
        }

        if (sub_category_id) {
          const subCategory = await SubCategory.findOne({
            _id: sub_category_id,
            category: category_id || listing.category,
            isDeleted: false,
          });
          if (!subCategory)
            return errorData(res, 404, false, "Sub-category not found");
        }

        let parsedAdditionalFields = additional_fields;
        if (typeof additional_fields === "string") {
          try {
            parsedAdditionalFields = JSON.parse(additional_fields);
          } catch {
            parsedAdditionalFields = [];
          }
        }

        const { errors, validated } = await validateAdditionalFields(
          parsedAdditionalFields,
        );
        if (errors.length)
          return errorData(res, 400, false, "Validation failed", { errors });

        if (title !== undefined) {
          const cleanTitle = String(title).trim();
          const duplicateListing = await MarketplaceListing.findOne({
            title: buildCaseInsensitiveExactRegex(cleanTitle),
            isDeleted: false,
            _id: { $ne: listing._id },
          })
            .select("_id")
            .lean();
          if (duplicateListing) {
            return sendStructuredError(
              res,
              409,
              "Listing of this name already exists",
              { title: "Listing of this name already exists" },
            );
          }

          if (cleanTitle !== listing.title) {
            listing.title = cleanTitle;
            listing.slug = await generateUniqueSlug(
              MarketplaceListing,
              cleanTitle,
              listing._id,
              "marketplace",
            );
          }
        }

        if (category_id) listing.category = category_id;
        listing.subCategory = sub_category_id || null;
        if (description !== undefined) listing.description = description;
        if (condition !== undefined) listing.condition = condition;
        listing.price = {
          amount: price_amount || null,
          currency: price_currency,
          isNegotiable: Boolean(price_negotiable),
          isFixed: Boolean(price_fixed),
          isFree: Boolean(price_free),
          priceType:
            price_type ||
            (price_free
              ? "free"
              : price_negotiable
                ? "contact_for_price"
                : price_amount != null
                  ? "amount"
                  : "contact_for_price"),
        };
        listing.additionalFields = validated;
        break;
      }

      /* ── STEP 2 – MEDIA (IMAGES) ── */
      case 2: {
        const hasNewImages = req.files?.images?.length > 0;

        // Collect existing images sent from frontend (already saved paths)
        let existingImages = req.body.images
          ? Array.isArray(req.body.images)
            ? req.body.images
            : [req.body.images]
          : [];

        // Filter to only string paths (existing), not file objects
        existingImages = existingImages.filter(
          (img) => typeof img === "string",
        );

        const hasAnyImages = hasNewImages || existingImages.length > 0;

        if (!hasAnyImages) {
          return errorData(res, 400, false, "Please upload at least one image");
        }

        // Handle images — cap at 10 total
        const newImages = hasNewImages
          ? req.files.images.map((img) => img.path)
          : [];

        const combined = [...existingImages, ...newImages];
        listing.images = combined.slice(0, 10);

        break;
      }

      /* ── STEP 3 – CONTACT & SOCIAL DETAILS (COMBINED) ── */
      case 3: {
        listing.contactPersonName = req.body.name || null;
        listing.email = req.body.email || null;
        const normalizeCc = (code) => {
          if (!code) return null;
          const s = String(code).trim();
          if (!s) return null;
          return s.startsWith("+") ? s : `+${s.replace(/\D/g, "")}`;
        };
        listing.countryCode = normalizeCc(req.body.country_code) || "+971";
        listing.mobileNumber = req.body.mobile_number || null;
        listing.altCountryCode = normalizeCc(req.body.alt_country_code);
        listing.alternateMobileNumber = req.body.second_mobile_number || null;
        listing.locality = req.body.locality || null;
        listing.address = req.body.address || null;
        listing.city = req.body.city_id || null;

        // Social Links
        if (req.body.hasWebsite !== undefined) {
          listing.hasWebsite = req.body.hasWebsite === "true" || req.body.hasWebsite === true;
        }
        if (req.body.websiteLink !== undefined) listing.websiteLink = req.body.websiteLink || null;
        if (req.body.videoLink !== undefined) listing.videoLink = req.body.videoLink || null;
        listing.socialLinks = {
          facebook: req.body.facebook || null,
          instagram: req.body.instagram || null,
          twitter: req.body.twitter || null,
          linkedin: req.body.linkedin || null,
          youtube: req.body.youtube || null,
        };

        // Auto generate SEO metadata for marketplace: "{title} available in {locality}, {cityName}."
        const generatedSeo = await autoGenerateSeo({
          type: "marketplace",
          title: listing.title,
          description: listing.description,
          categoryId: listing.category,
          cityId: listing.city,
          locality: listing.locality,
          existingSeo: listing.seo,
        });
        listing.seo = generatedSeo;
        break;
      }

      /* ── STEP 4 – PLAN & PUBLISH (NEW) OR LEGACY SEO ── */
      case 4: {
        if (req.body.plan_id) {
          if (listing.stepCompleted < 3) {
            return errorData(res, 400, false, "Please complete all previous steps before publishing");
          }
          listing.plan = req.body.plan_id || null;
          listing.isPublished = true;
          listing.status = "pending";
        } else {
          listing.seo = {
            title: req.body.seo_title || null,
            description: req.body.seo_description || null,
          };
        }
        break;
      }

      /* ── STEP 5 – PLAN & PUBLISH ── */
      case 5: {
        if (listing.stepCompleted < 3) {
          return errorData(
            res,
            400,
            false,
            "Please complete all previous steps before publishing",
          );
        }

        listing.plan = req.body.plan_id || null;
        listing.isPublished = true;
        listing.status = "pending";
        break;
      }

      default:
        return errorData(res, 400, false, "Invalid step");
    }

    listing.stepCompleted = Math.max(listing.stepCompleted, Number(step));
    listing.formUpdated = buildFormUpdatedMeta(actor, "marketplace", step);
    await listing.save();

    return successData(res, 200, true, `Step ${step} saved successfully`, {
      id: listing._id,
      slug: listing.slug,
      stepCompleted: listing.stepCompleted,
    });
  } catch (error) {
    return handleListingControllerError(
      res,
      error,
      "Update marketplace listing step",
      {
        duplicateField: "title",
        duplicateMessage: "Listing of this name already exists",
      },
    );
  }
};

/* ── GET ALL (paginated + filtered) ── */
export const getAllMarketplaceListings = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    // ✅ DEBUG: Log what's actually coming in
    console.log("Query Params Received:", req.query);

    // Base filter — only non-deleted listings
    const filter = { isDeleted: false };

    // Role filter
    if (req.query.role && req.query.role !== "all") {
      const roleNum = Number(req.query.role);
      if (!isNaN(roleNum)) {
        const roleUserIds = await User.distinct("_id", {
          $or: [{ roles: roleNum }, { role: roleNum }],
        });
        filter.createdBy = { $in: roleUserIds };
      }
    }

    // Default to 'approved' if no status is specified
    if (!req.query.status) {
      filter.status = "approved";
    }

    // Optional filters from query params
    if (req.query.condition) filter.condition = req.query.condition;

    // City filter - support city_id or city (slug/name)
    if (req.query.city_id) {
      filter.city = req.query.city_id;
    } else if (req.query.city) {
      const cityDoc = await City.findOne({
        $or: [
          { slug: req.query.city.toLowerCase() },
          { name: new RegExp(`^${req.query.city}$`, "i") },
        ],
      });
      if (cityDoc) {
        filter.city = cityDoc._id;
      }
    }

    if (req.query.category_id) filter.category = req.query.category_id;
    if (req.query.sub_category_id)
      filter.subCategory = req.query.sub_category_id;
    if (req.query.is_sold !== undefined)
      filter.isSold = req.query.is_sold === "true";
    if (req.query.is_published !== undefined)
      filter.isPublished = req.query.is_published === "true";
    if (req.query.is_verified !== undefined)
      filter.isVerified = req.query.is_verified === "true";

    // Price range
    if (req.query.min_price || req.query.max_price) {
      filter["price.amount"] = {};
      if (req.query.min_price)
        filter["price.amount"].$gte = Number(req.query.min_price);
      if (req.query.max_price)
        filter["price.amount"].$lte = Number(req.query.max_price);
    }

    // Free items toggle
    if (req.query.is_free === "true") filter["price.isFree"] = true;

    // Search filter
    if (req.query.search) {
      const searchRegex = new RegExp(req.query.search, "i");
      filter.$or = [{ title: searchRegex }, { description: searchRegex }];
    }

    // ✅ Status filter with validation
    const VALID_STATUSES = ["pending", "approved", "rejected"];
    if (req.query.status) {
      const statusValue = req.query.status.trim().toLowerCase();
      if (VALID_STATUSES.includes(statusValue)) {
        filter.status = statusValue;
      } else {
        return errorData(
          res,
          400,
          false,
          `Invalid status. Must be one of: ${VALID_STATUSES.join(", ")}`,
        );
      }
    }

    // ✅ DEBUG: Log the final filter being passed to MongoDB
    console.log("Final MongoDB Filter:", JSON.stringify(filter));

    const [
      listings,
      totalFiltered,
      totalAll,
      totalPending,
      totalApproved,
      totalRejected,
    ] = await Promise.all([
      MarketplaceListing.find(filter)
        .populate("category", "name")
        .populate("subCategory", "name")
        .populate("city", "name")
        .populate("plan", "name")
        .populate("createdBy", "name email phone country_code roles")
        .populate("approvedBy", "name email phone country_code")
        .populate("rejectedBy", "name email phone country_code")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      MarketplaceListing.countDocuments(filter),
      MarketplaceListing.countDocuments({ isDeleted: false }),
      MarketplaceListing.countDocuments({
        isDeleted: false,
        status: "pending",
      }),
      MarketplaceListing.countDocuments({
        isDeleted: false,
        status: "approved",
      }),
      MarketplaceListing.countDocuments({
        isDeleted: false,
        status: "rejected",
      }),
    ]);

    const totalPages = Math.ceil(totalFiltered / limit);

    return successData(res, 200, true, "Listings fetched successfully", {
      listings,
      pagination: {
        total: totalFiltered,
        page,
        limit,
        totalPages,
        hasMore: page < totalPages,
        nextPage: page < totalPages ? page + 1 : null,
      },
      totalAll,
      statusCounts: {
        pending: totalPending,
        approved: totalApproved,
        rejected: totalRejected,
      },
    });
  } catch (error) {
    console.warn("Marketplace listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

/* ── GET SINGLE BY SLUG ── */
export const getMarketplaceListingBySlug = async (req, res) => {
  try {
    const { slug } = req.params;
    if (!slug) return errorData(res, 400, false, "Slug is required");

    let listing = await MarketplaceListing.findOne({
      slug,
      isDeleted: false,
    })
      .populate("category", "name")
      .populate("subCategory", "name")
      .populate("city", "name")
      .populate("additionalFields.field_id", "field_label field_type")
      .lean();

    if (!listing && mongoose.Types.ObjectId.isValid(slug)) {
      listing = await MarketplaceListing.findOne({
        _id: slug,
        isDeleted: false,
      })
        .populate("category", "name")
        .populate("subCategory", "name")
        .populate("city", "name")
        .populate("additionalFields.field_id", "field_label field_type")
        .lean();
    }

    if (!listing && typeof slug === "string" && slug.length >= 10) {
      const prefix = slug.slice(0, 35);
      listing = await MarketplaceListing.findOne({
        slug: { $regex: `^${prefix}`, $options: "i" },
        isDeleted: false,
      })
        .populate("category", "name")
        .populate("subCategory", "name")
        .populate("city", "name")
        .populate("additionalFields.field_id", "field_label field_type")
        .lean();
    }

    if (!listing) return errorData(res, 404, false, "Listing not found");

    const userRoles = Array.isArray(req.user?.roles)
      ? req.user.roles.map(Number)
      : req.user?.role
        ? [Number(req.user.role)]
        : [];
    const isAdminOrEditor = userRoles.some((r) => [1, 2].includes(r));
    const requesterId = req.user?.id || req.user?._id;
    const isOwner =
      requesterId &&
      listing.createdBy &&
      String(listing.createdBy) === String(requesterId);
    const isEditMode = req.query?.forEdit === "true";

    if (
      listing.status !== "approved" &&
      !isAdminOrEditor &&
      !(isOwner && isEditMode)
    ) {
      return errorData(res, 404, false, "Listing not found");
    }

    return successData(res, 200, true, "Listing fetched successfully", listing);
  } catch (error) {
    console.warn("Marketplace listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

//get listing by user
export const getMarketplaceListingByUser = async (req, res) => {
  console.log("req.user get listing by user", req.user);
  try {
    const id = req.user.id;

    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    // const listings = await MarketplaceListing.find({
    //   createdBy: id,
    //   isDeleted: false,
    // })
    //   .populate("category", "name")
    //   .populate("subCategory", "name")
    //   .populate("city", "name")
    //   .populate("additionalFields.field_id", "field_label field_type")
    //   .lean();

    const [
      listings,
      total,
      pendingCount,
      approvedCount,
      rejectedCount,
      publishedCount,
      verifiedCount,
    ] = await Promise.all([
      MarketplaceListing.find({
        createdBy: id,
        isDeleted: false,
      })
        .populate("category", "name iconSvg")
        .populate("subCategory", "name")
        .populate("city", "name")
        .populate("plan", "name")
        .populate("additionalFields.field_id", "field_label field_type")
        .populate("createdBy", "name email phone avatar") // optional: show owner info
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      MarketplaceListing.countDocuments({
        createdBy: id,
        isDeleted: false,
      }),
      MarketplaceListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        status: "pending",
      }),
      MarketplaceListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        status: "approved",
      }),
      MarketplaceListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        status: "rejected",
      }),
      MarketplaceListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        isPublished: true,
      }),
      MarketplaceListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        isVerified: true,
      }),
    ]);

    if (!listings.length && page === 1)
      return errorData(res, 404, false, "No listings found for this user");

    return successData(res, 200, true, "Listings fetched successfully", {
      total,
      statistics: {
        pending: pendingCount,
        approved: approvedCount,
        rejected: rejectedCount,
        published: publishedCount,
        verified: verifiedCount,
      },
      listings,
    });
  } catch (error) {
    console.warn("Marketplace listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

/* ── MARK AS SOLD ── */
export const markMarketplaceListingAsSold = async (req, res) => {
  try {
    const { slug } = req.params;
    if (!slug) return errorData(res, 400, false, "Slug is required");

    const listing = await MarketplaceListing.findOne({
      slug,
      isDeleted: false,
    });
    if (!listing) return errorData(res, 404, false, "Listing not found");

    // Ownership check
    if (
      listing.createdBy &&
      req.user?.id &&
      listing.createdBy.toString() !== req.user.id.toString()
    ) {
      return errorData(
        res,
        403,
        false,
        "Forbidden: you do not own this listing",
      );
    }

    listing.isSold = true;
    await listing.save();

    // Update User statistics
    if (listing.createdBy) {
      await User.findByIdAndUpdate(listing.createdBy, {
        $inc: { statistics_soldItems: 1 },
      });
    }

    return successData(res, 200, true, "Listing marked as sold", {
      slug: listing.slug,
    });
  } catch (error) {
    console.warn("Mark as sold error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

/* ── SOFT DELETE ── */
export const deleteMarketplaceListing = async (req, res) => {
  try {
    const { slug } = req.params;
    if (!slug) return errorData(res, 400, false, "Slug is required");

    const isObjectId = /^[0-9a-fA-F]{24}$/.test(slug);
    const listing = await MarketplaceListing.findOne({
      $or: [isObjectId ? { _id: slug } : null, { slug }].filter(Boolean),
      isDeleted: false,
    });
    if (!listing) return errorData(res, 404, false, "Listing not found");

    // Ownership check
    const actor = await resolveActorMeta(req.user);

    if (
      !actor.isAdminOrEditor &&
      listing.createdBy &&
      req.user?.id &&
      listing.createdBy.toString() !== req.user.id.toString()
    ) {
      return errorData(
        res,
        403,
        false,
        "Forbidden: you do not own this listing",
      );
    }

    listing.isDeleted = true;
    await listing.save();

    googleIndexingService.notify(
      `${APP_BASE_URL}/marketplace/${listing.slug}`,
      "URL_DELETED",
    );

    // Update User statistics
    if (listing.createdBy) {
      await User.findByIdAndUpdate(listing.createdBy, {
        $inc: {
          statistics_activeListings: -1,
          statistics_totalListings: -1,
          statistics_ProductListings: -1,
          statistics_marketPlaceListings: -1,
        },
      });
    }

    return successData(res, 200, true, "Listing deleted successfully", {
      id: listing._id,
    });
  } catch (error) {
    console.warn("Marketplace listing delete error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// update status
export const updateMarketplaceListingStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, rejectionReason } = req.body;
    const adminId = req.user?.id || req.user?._id;

    // ── Validate status value ─────────────────────────────────────────────
    const allowedStatuses = ["approved", "rejected", "unapproved"];
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be 'approved', 'rejected', or 'unapproved'",
      });
    }

    // ── Rejection must have a reason ──────────────────────────────────────
    const effectiveReason = (rejectionReason || req.body.reason || "").trim();
    if (status === "rejected" && !effectiveReason) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required when rejecting a listing",
      });
    }

    // ── Find the listing ──────────────────────────────────────────────────
    const listing = await MarketplaceListing.findById(id)
      .populate("category", "name")
      .populate("createdBy", "name email phone country_code");
    if (!listing) {
      return res.status(404).json({
        success: false,
        message: "Listing not found",
      });
    }

    // ── Update fields based on status ─────────────────────────────────────
    // "unapproved" is a UI concept — it maps back to "pending" in the schema
    if (status === "approved") {
      listing.status = "approved";
      listing.approvedBy = adminId;
      listing.rejectedBy = null;
      listing.rejectionReason = null;
      googleIndexingService.notify(
        `${APP_BASE_URL}/marketplace/${listing.slug}`,
        "URL_UPDATED",
      );
    } else if (status === "rejected") {
      listing.status = "rejected";
      listing.rejectedBy = adminId;
      listing.rejectionReason = effectiveReason;
      listing.approvedBy = null;
      googleIndexingService.notify(
        `${APP_BASE_URL}/marketplace/${listing.slug}`,
        "URL_DELETED",
      );
    } else if (status === "unapproved") {
      // Reset back to pending — clears any prior approval/rejection
      listing.status = "pending";
      listing.approvedBy = null;
      listing.rejectedBy = null;
      listing.rejectionReason = null;
      googleIndexingService.notify(
        `${APP_BASE_URL}/marketplace/${listing.slug}`,
        "URL_DELETED",
      );
    }

    await listing.save();

    // ── Send WhatsApp Message FIRST (never blocked by email/push) ────────
    if (status !== "unapproved") {
      let userDoc = null;
      const creatorId = listing.createdBy?._id || listing.createdBy;
      if (creatorId) {
        try {
          userDoc = await User.findById(creatorId).lean();
        } catch (uErr) {
          console.warn("Could not fetch userDoc for marketplace listing:", uErr.message);
        }
      }

      // ── Send WhatsApp Message ──
      const shouldSendWhatsapp = req.body.sendWhatsapp !== false;

      if (shouldSendWhatsapp) {
        try {
          const phone =
            req.body.whatsappPhone ||
            listing.mobileNumber ||
            listing.phone ||
            listing.contactNumber ||
            listing.alternateMobileNumber ||
            listing.createdBy?.phone ||
            listing.createdBy?.mobileNumber ||
            listing.createdBy?.phoneNumber ||
            userDoc?.phone ||
            userDoc?.mobileNumber ||
            userDoc?.phoneNumber;

          const rawCc = String(
            req.body.whatsappCountryCode ||
            listing.countryCode ||
            listing.createdBy?.country_code ||
            listing.createdBy?.countryCode ||
            userDoc?.country_code ||
            userDoc?.countryCode ||
            "+971"
          ).trim();
          const countryCode = rawCc.startsWith("+") ? rawCc : "+" + rawCc.replace(/\D/g, "");

          const recipientName =
            listing.contactPersonName ||
            listing.createdBy?.name ||
            userDoc?.name ||
            listing.title ||
            "Valued Seller";
          const listingUrl = APP_BASE_URL + "/marketplace/" + listing.slug;
          const dashboardUrl = APP_BASE_URL + "/dashboard";

          let text = req.body.whatsappMessage;
          if (!text) {
            if (status === "approved") {
              text = `Hello *${recipientName}*, 🎉 Congratulations! Your marketplace listing *"${listing.title}"* has been approved and is now live on AddressGuru UAE.\n\n🛍️ *Listing Details:*\n• *Item:* ${listing.title}\n• *Live URL:* ${listingUrl}\n\nYou can manage your listing details and buyer inquiries anytime from your dashboard:\n👉 ${dashboardUrl}\n\nThank you for selling on AddressGuru UAE!`;
            } else if (status === "rejected") {
              const reasonText = effectiveReason || "Details need revision";
              const noteText = req.body.adminNote ? "\n\n📝 *Admin Note:*\n" + req.body.adminNote.trim() : "";
              text = `Hello *${recipientName}*, Thank you for submitting *"${listing.title}"* on AddressGuru UAE. Our team reviewed your item, but it requires updates before approval.\n\n⚠️ *Reason for Rejection:*\n${reasonText}${noteText}\n\nPlease log in to your dashboard to make the necessary changes and resubmit:\n👉 ${dashboardUrl}\n\nNeed help? Contact support@addressguru.ae`;
            }
          }

          if (phone && text) {
            if (req.body.mediaUrl) {
              await sendMediaMessage({
                to: phone,
                text,
                countryCode,
                mediaUrl: req.body.mediaUrl,
                messageType: req.body.mediaType || "document",
              });
            } else {
              await sendTextMessage({ to: phone, text, countryCode });
            }
            console.log("✅ WhatsApp " + status + " message sent for marketplace item to " + phone);
          } else {
            console.warn("⚠️ WhatsApp marketplace message not sent: phone (" + phone + ") or text is missing");
          }
        } catch (waErr) {
          console.warn("❌ WhatsApp send failed in updateMarketplaceListingStatus:", waErr.message);
        }
      }

      // ── Send Email & Push Notification ──
      const shouldSendEmail = req.body.sendEmail !== false;
      const targetEmail = listing.email || listing.createdBy?.email || userDoc?.email;

      if (shouldSendEmail && targetEmail) {
        try {
          await sendApprovedAndRejectedListingMail(
            targetEmail,
            listing.contactPersonName || listing.createdBy?.name || userDoc?.name || listing.title,
            status,
            status === "rejected" ? effectiveReason : null,
            {
              businessName: listing.title,
              category: listing.category?.name || "Marketplace",
              listingUrl: APP_BASE_URL + "/marketplace/" + listing.slug,
              dashboardUrl: APP_BASE_URL + "/dashboard",
            }
          );
          console.log("✅ Mail sent to " + targetEmail + " for status: " + status);

          const pushUserId = listing.createdBy?._id || listing.createdBy;
          if (pushUserId) {
            const pushTitle =
              status === "approved"
                ? "Marketplace Listing Approved 🎉"
                : "Marketplace Listing Rejected ❌";
            const pushBody =
              status === "approved"
                ? "Congratulations! Your marketplace listing \"" + listing.title + "\" has been successfully approved."
                : "We're sorry, your marketplace listing \"" + listing.title + "\" was rejected. " + (effectiveReason ? "Reason: " + effectiveReason : "");

            await sendPushNotification(pushUserId, pushTitle, pushBody, {
              type: "MARKETPLACE_LISTING_STATUS",
              listingId: listing._id.toString(),
              status: status,
            });
          }
        } catch (mailError) {
          console.warn("❌ Mail/Notification send failed:", mailError.message);
        }
      }
    }

    // ── Populate & respond ────────────────────────────────────────────────
    await listing.populate("approvedBy rejectedBy", "name email");

    return res.status(200).json({
      success: true,
      message: `Listing ${status === "unapproved" ? "moved back to pending" : status} successfully`,
      data: {
        _id: listing._id,
        title: listing.title, // correct field for MarketplaceListing
        status: listing.status,
        approvedBy: listing.approvedBy,
        rejectedBy: listing.rejectedBy,
        rejectionReason: listing.rejectionReason,
      },
    });
  } catch (error) {
    console.error("updateListingStatus error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// get approved listings with pagination
export const getApprovedListings = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    const listings = await MarketplaceListing.find({ status: "approved" })
      .populate("category", "name")
      .populate("subCategory", "name")
      .populate("city", "name")
      .populate("additionalFields.field_id", "field_label field_type")
      .skip(skip)
      .limit(limit)
      .lean();

    if (!listings.length)
      return errorData(res, 404, false, "No listings found");

    return successData(
      res,
      200,
      true,
      "Listing fetched successfully",
      listings || [],
    ); // Ensure array
  } catch (error) {
    console.warn("Marketplace listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── GET Category Info (Subcategories + Additional Fields) ────────────────────
export const getMarketplaceCategoryInfo = async (req, res) => {
  try {
    const { categoryId } = req.params;

    if (!categoryId) {
      return errorData(res, 400, false, "Category id is required");
    }

    const [subCategories, additionalFields] = await Promise.all([
      SubCategory.find({ category: categoryId, isDeleted: false }).select(
        "name _id slug",
      ),
      AdditionalField.find({
        category_id: categoryId,
        is_inside_form: true,
        is_deleted: false,
      }).sort({ createdAt: 1 }),
    ]);

    return successData(res, 200, true, "Category info fetched successfully", {
      subCategories: subCategories || [],
      additionalFields: additionalFields || [],
    });
  } catch (error) {
    console.warn("Marketplace category info fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── PUBLISH LISTING BY USER/ADMIN ───────────────────────────────────────────
export const publishListing = async (req, res) => {
  try {
    const { identifier } = req.params;
    const isObjectId = identifier.match(/^[0-9a-fA-F]{24}$/);

    const listing = await MarketplaceListing.findOne({
      $or: [
        { _id: isObjectId ? identifier : undefined },
        { slug: identifier },
      ].filter(Boolean),
      isDeleted: false,
    });

    if (!listing) return errorData(res, 404, false, "Listing not found");

    // Ownership check
    const userRole = req.user?.roles?.includes(1);
    if (
      listing.createdBy &&
      req.user?.id &&
      listing.createdBy.toString() !== req.user.id.toString() &&
      !userRole
    ) {
      return errorData(
        res,
        403,
        false,
        "Forbidden: you do not own this listing",
      );
    }

    listing.isPublished = true;
    await listing.save();

    // Notify Google indexing (Keeping commented as per user's manual edits)
    // try {
    //   googleIndexingService.notify(`${APP_BASE_URL}/marketplace/${listing.slug}`, "URL_UPDATED");
    // } catch (err) {
    //   console.warn("Google Indexing notify failed:", err);
    // }

    return successData(res, 200, true, "Listing published successfully", {
      id: listing._id,
      isPublished: listing.isPublished,
    });
  } catch (error) {
    console.warn("Listing publish error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── UNPUBLISH LISTING BY USER/ADMIN ─────────────────────────────────────────
export const unpublishListing = async (req, res) => {
  try {
    const { identifier } = req.params;
    const isObjectId = identifier.match(/^[0-9a-fA-F]{24}$/);

    const listing = await MarketplaceListing.findOne({
      $or: [
        { _id: isObjectId ? identifier : undefined },
        { slug: identifier },
      ].filter(Boolean),
      isDeleted: false,
    });

    if (!listing) return errorData(res, 404, false, "Listing not found");

    // Ownership check
    const userRole = req.user?.roles?.includes(1);
    if (
      listing.createdBy &&
      req.user?.id &&
      listing.createdBy.toString() !== req.user.id.toString() &&
      !userRole
    ) {
      return errorData(
        res,
        403,
        false,
        "Forbidden: you do not own this listing",
      );
    }

    listing.isPublished = false;
    await listing.save();

    // Notify Google indexing (Keeping commented as per user's manual edits)
    // try {
    //   googleIndexingService.notify(`${APP_BASE_URL}/marketplace/${listing.slug}`, "URL_DELETED");
    // } catch (err) {
    //   console.warn("Google Indexing notify failed:", err);
    // }

    return successData(res, 200, true, "Listing unpublished successfully", {
      id: listing._id,
      isPublished: listing.isPublished,
    });
  } catch (error) {
    console.warn("Listing unpublish error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};
