import { autoGenerateSeo } from "../utils/seoGenerator.js";
// ─── businessListingController.js ────────────────────────────────────────────
import BusinessListing from "../model/businessListingSchema.js";
import AdditionalField from "../model/additionalFieldSchema.js";
import Category from "../model/categoriesSchema.js";
import SubCategory from "../model/subCategoriesSchema.js";
import categoryFeatures from "../model/categoryFeatures.js";
import Feature from "../model/featureSchema.js";
import User from "../model/userSchema.js";
import slugify from "slugify";
import { successData, errorData } from "../services/helper.js";
import { APP_BASE_URL } from "../services/constant.js";
import CitiesSchema from "../model/CitiesSchema.js";
import {
  sendApprovedAndRejectedListingMail,
  sendListingSubmittedMail,
  sendTopBusinessesDigestMail,
} from "../utils/sendMail.js";
import googleIndexingService from "../services/googleIndexing.service.js";
import { sendPushNotification } from "../services/notification.service.js";
import DigestMailLog from "../model/digestMailLogSchema.js";
import ListingStats from "../model/listingStatsSchema.js";
import ReviewListing from "../model/reviewListingSchema.js";
import Room from "../model/roomsSchema.js";
import Plan from "../model/plansSchema.js";
import { buildSearchText } from "../modules/search/search.utils.js";
import {
  applyBusinessPlanGating,
  hasUserUsedFreeListing,
  isFreePlanDoc,
} from "../utils/planAccess.js";
import FollowUp from "../model/followUpSchema.js";
import mongoose from "mongoose";
import businessListingSchema from "../model/businessListingSchema.js";
import { generateEmbeddingForListing } from "../modules/ai-search/businessEmbedding.service.js";
import { upsertCacheEntry } from "../modules/ai-search/businessSearch.service.js";
import {
  sendTextMessage,
  sendMediaMessage,
} from "../modules/whatsapp/services/whatsappMessage.js";
import {
  buildCaseInsensitiveExactRegex,
  buildFormUpdatedMeta,
  generateUniqueSlug,
  handleListingControllerError,
  resolveActorMeta,
  sendStructuredError,
} from "../utils/listingFormHelper.js";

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

    // For price fields, store { amount, currency } cleanly
    // For checkbox fields, keep only valid options from checkbox_items
    // For dropdown fields, keep only valid option from dropdown_items
    // For everything else, store the value as-is
    let storedValue;
    if (doc.field_type === "price") {
      storedValue = {
        amount: Number(submitted.value?.amount),
        currency: submitted.value?.currency || "AED",
      };
    } else if (doc.field_type === "checkbox") {
      const allowed = new Set(doc.checkbox_items || []);
      storedValue = Array.isArray(submitted.value)
        ? submitted.value.filter((val) => allowed.has(val))
        : [];
    } else if (doc.field_type === "dropdown") {
      storedValue = (doc.dropdown_items || []).includes(submitted.value)
        ? submitted.value
        : null;
    } else {
      storedValue = submitted.value ?? null;
    }

    const validatedItem = {
      field_id: doc._id,
      field_label: doc.field_label,
      field_type: doc.field_type,
      value: storedValue,
    };

    const existingIndex = validated.findIndex(
      (v) => v.field_id.toString() === doc._id.toString(),
    );
    if (existingIndex >= 0) {
      validated[existingIndex] = validatedItem;
    } else {
      validated.push(validatedItem);
    }
  }

  return { errors, validated };
};
// ─── Helper: coerce value to array ────────────────────────────────────────────
const toArray = (val) => (Array.isArray(val) ? val : [val].filter(Boolean));
// ─── Helper: parse JSON string safely ─────────────────────────────────────────
const parseJSON = (val, fallback = null) => {
  if (typeof val !== "string") return val ?? fallback;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
};
// ─── Helper: validate required active category features & working hours ──────
const hasValidWorkingHours = (hours) => {
  if (!hours || typeof hours !== "object") return false;
  return Object.values(hours).some(
    (s) =>
      s &&
      (s.is_open === "1" || s.is_open === true || s.is_open === 1) &&
      (s.is_24_hours === "1" ||
        s.is_24_hours === true ||
        (Boolean(s.open_time) && Boolean(s.close_time))),
  );
};

const validateRequiredCategoryFeatures = async (
  categoryId,
  { facilities = [], services = [], courses = [], paymentModes = [] } = {},
) => {
  const errors = {};
  if (!categoryId) return errors;

  const [catFeat, activePaymentCount] = await Promise.all([
    categoryFeatures
      .findOne({ category: categoryId })
      .populate({
        path: "facilities",
        match: { isDeleted: false },
        select: "_id",
      })
      .populate({
        path: "services",
        match: { isDeleted: false },
        select: "_id",
      })
      .populate({
        path: "courses",
        match: { isDeleted: false },
        select: "_id",
      })
      .lean(),
    Feature.countDocuments({ type: "payment_mode", isDeleted: false }),
  ]);

  const activeFacilitiesCount = (catFeat?.facilities || []).length;
  const activeServicesCount = (catFeat?.services || []).length;
  const activeCoursesCount = (catFeat?.courses || []).length;

  if (activeFacilitiesCount > 0 && toArray(facilities).length === 0) {
    errors.facilities = "Please select at least one facility";
  }
  if (activeServicesCount > 0 && toArray(services).length === 0) {
    errors.services = "Please select at least one service";
  }
  if (activeCoursesCount > 0 && toArray(courses).length === 0) {
    errors.courses = "Please select at least one course";
  }
  if (activePaymentCount > 0 && toArray(paymentModes).length === 0) {
    errors.payments = "Please select at least one payment method";
  }

  return errors;
};

// ─── POST /business-listings ──────────────────────────────────────────────────
export const createListing = async (req, res) => {
  console.log("req.user testing create listing", req.user);
  try {
    const {
      category_id,
      sub_category_id,
      business_name,
      business_address,
      ad_description,
      establishment_year,
      uen_number,
      facilities = [],
      services = [],
      courses = [],
      payments = [],
      hours,
      additional_fields = [],
      city_id,
    } = req.body;

    // Validate category
    const category = await Category.findOne({
      _id: category_id,
      isDeleted: false,
    });
    if (!category) return errorData(res, 404, false, "Category not found");

    // Validate sub-category if provided
    if (sub_category_id) {
      const subCategory = await SubCategory.findOne({
        _id: sub_category_id,
        category: category_id,
        isDeleted: false,
      });
      if (!subCategory)
        return errorData(res, 404, false, "Sub-category not found");
    }

    const cleanName = String(business_name || "").trim();

    // Check duplicate business name ONLY within the same city when city is provided.
    // Same business name in a different city is allowed (city is selected in Step 2).
    if (city_id) {
      const existingListing = await BusinessListing.findOne({
        businessName: buildCaseInsensitiveExactRegex(cleanName),
        city: city_id,
        isDeleted: false,
      })
        .select("_id")
        .lean();
      if (existingListing) {
        return sendStructuredError(
          res,
          409,
          "A listing with this business name already exists in this city",
          {
            business_name:
              "A listing with this business name already exists in this city",
          },
        );
      }
    }

    const parsedHours = parseJSON(hours, null);
    const parsedAdditionalFields = parseJSON(additional_fields, []);

    const actor = await resolveActorMeta(req.user);
    if (!actor.isAdminOrEditor) {
      const featureErrors = await validateRequiredCategoryFeatures(category_id, {
        facilities,
        services,
        courses,
        paymentModes: payments,
      });
      if (!hasValidWorkingHours(parsedHours)) {
        featureErrors.hours =
          "Please select opening and closing timings for at least one day";
      }
      if (Object.keys(featureErrors).length > 0) {
        return sendStructuredError(
          res,
          400,
          Object.values(featureErrors)[0],
          featureErrors,
        );
      }
    }

    const { errors, validated } = await validateAdditionalFields(
      Array.isArray(parsedAdditionalFields) ? parsedAdditionalFields : [],
    );

    if (errors.length)
      return errorData(res, 400, false, "Validation failed", { errors });

    const slug = await generateUniqueSlug(
      BusinessListing,
      cleanName,
      null,
      "business",
    );

    const listing = await BusinessListing.create({
      category: category_id,
      subCategory: sub_category_id || null,
      businessName: cleanName,
      businessAddress: business_address,
      description: ad_description || null,
      establishedYear: establishment_year || null,
      taxNumber: uen_number || null,
      ...(city_id ? { city: city_id } : {}),
      facilities: toArray(facilities),
      services: toArray(services),
      courses: toArray(courses),
      paymentModes: toArray(payments),
      workingHours: parsedHours,
      additionalFields: validated,
      slug,
      stepCompleted: 1,
      isVerified: false,
      isPublished: false,
      createdBy: req.user.id,
      seo: {
        title: req.body.seo_title?.trim() || business_name,
        description: req.body.seo_description?.trim() || null,
      },
    });
    // 🔥 BUILD SEARCH TEXT

    // 1. Get features
    const featureDocs = await Feature.find({
      _id: {
        $in: [
          ...listing.facilities,
          ...listing.services,
          ...listing.courses,
          ...listing.paymentModes,
        ],
      },
    }).select("name");

    const featureNames = featureDocs.map((f) => f.name);

    // 2. Category name
    const categoryName = category.name.toLowerCase();

    // 3. City name (might be null in step 1)
    let cityName = "";
    let cityDoc = null;
    if (listing.city) {
      cityDoc = await CitiesSchema.findById(listing.city);
      cityName = cityDoc?.name || "";
    }
    listing.cityNameLower = cityName.toLowerCase(); // cityName already has the value
    listing.searchText = buildSearchText({
      businessName: listing.businessName,
      description: listing.description,
      categoryName,
      featureNames,
    });

    // 5. Save again
    await listing.save();

    // Update User statistics
    await User.findByIdAndUpdate(req.user.id, {
      $inc: {
        statistics_totalListings: 1,
        statistics_activeListings: 1,
      },
    });

    return successData(res, 201, true, "Listing created successfully", {
      id: listing._id,
      slug: listing.slug,
    });
  } catch (error) {
    return handleListingControllerError(res, error, "Create listing", {
      duplicateField: "business_name",
      duplicateMessage:
        "A listing with this business name already exists in this city",
    });
  }
};

export const updateListingStep = async (req, res) => {
  try {
    const { slug, step } = req.params;

    const actor = await resolveActorMeta(req.user);
    const isAdminOrEditor = actor.isAdminOrEditor;

    const isObjectId = mongoose.Types.ObjectId.isValid(slug);
    const filter = {
      ...(isObjectId ? { $or: [{ slug }, { _id: slug }] } : { slug }),
      ...(!isAdminOrEditor ? { isDeleted: false } : {}),
    };

    const listing = await BusinessListing.findOne(filter);
    if (!listing) return errorData(res, 404, false, "Listing not found");

    // ── Ownership check ──
    if (
      listing.createdBy &&
      req.user?.id &&
      listing.createdBy.toString() !== req.user.id.toString() &&
      !isAdminOrEditor
    ) {
      return errorData(
        res,
        403,
        false,
        "Forbidden: you do not own this listing",
      );
    }

    switch (Number(step)) {
      /* ── STEP 1 – BUSINESS INFO ── */
      case 1: {
        const {
          category_id,
          sub_category_id,
          business_name,
          business_address,
          ad_description,
          establishment_year,
          uen_number,
          facilities = [],
          services = [],
          courses = [],
          payments = [],
          hours,
          additional_fields = [],
        } = req.body;

        // Validate category if provided
        if (category_id) {
          const category = await Category.findOne({
            _id: category_id,
            isDeleted: false,
          });
          if (!category)
            return errorData(res, 404, false, "Category not found");
        }
        // Validate sub-category if provided
        if (sub_category_id) {
          const subCategory = await SubCategory.findOne({
            _id: sub_category_id,
            category: category_id || listing.category,
            isDeleted: false,
          });
          if (!subCategory)
            return errorData(res, 404, false, "Sub-category not found");
        }
        // Check name conflict within same city (different cities are allowed)
        if (business_name !== undefined) {
          const cleanName = String(business_name).trim();
          const targetCity = req.body.city_id || listing.city;
          if (targetCity) {
            const conflict = await BusinessListing.findOne({
              businessName: buildCaseInsensitiveExactRegex(cleanName),
              city: targetCity,
              isDeleted: false,
              _id: { $ne: listing._id },
            })
              .select("_id")
              .lean();
            if (conflict) {
              return sendStructuredError(
                res,
                409,
                "A listing with this business name already exists in this city",
                {
                  business_name:
                    "A listing with this business name already exists in this city",
                },
              );
            }
          }
          if (cleanName !== listing.businessName) {
            listing.businessName = cleanName;
            listing.slug = await generateUniqueSlug(
              BusinessListing,
              cleanName,
              listing._id,
              "business",
            );
          }
        }

        const parsedHours = parseJSON(hours, null);
        const parsedAdditionalFields = parseJSON(additional_fields, []);

        if (!isAdminOrEditor) {
          const targetCategoryId = category_id || listing.category;
          const featureErrors = await validateRequiredCategoryFeatures(
            targetCategoryId,
            {
              facilities,
              services,
              courses,
              paymentModes: payments,
            },
          );
          if (!hasValidWorkingHours(parsedHours)) {
            featureErrors.hours =
              "Please select opening and closing timings for at least one day";
          }
          if (Object.keys(featureErrors).length > 0) {
            return sendStructuredError(
              res,
              400,
              Object.values(featureErrors)[0],
              featureErrors,
            );
          }
        }

        const { errors, validated } = await validateAdditionalFields(
          Array.isArray(parsedAdditionalFields) ? parsedAdditionalFields : [],
        );
        if (errors.length)
          return errorData(res, 400, false, "Validation failed", { errors });

        if (category_id) listing.category = category_id;
        listing.subCategory = sub_category_id || null;
        if (business_address !== undefined)
          listing.businessAddress = business_address;
        if (ad_description !== undefined) listing.description = ad_description;
        listing.establishedYear = establishment_year || null;
        listing.taxNumber = uen_number || null;
        listing.facilities = toArray(facilities);
        listing.services = toArray(services);
        listing.courses = toArray(courses);
        listing.paymentModes = toArray(payments);
        listing.workingHours = parsedHours;
        listing.additionalFields = validated;
        break;
      }

      /* ── STEP 2 – CONTACT & SOCIAL DETAILS (COMBINED) ── */
      case 2: {
        if (!isAdminOrEditor) {
          if (
            listing.stepCompleted < 1 ||
            !listing.businessName?.trim() ||
            !listing.businessAddress?.trim() ||
            !listing.description?.trim()
          ) {
            return errorData(
              res,
              400,
              false,
              "Please complete Step 1 (Business Information) before proceeding to Step 2",
            );
          }
          const step1FeatErrors = await validateRequiredCategoryFeatures(
            listing.category,
            {
              facilities: listing.facilities,
              services: listing.services,
              courses: listing.courses,
              paymentModes: listing.paymentModes,
            },
          );
          if (Object.keys(step1FeatErrors).length > 0) {
            return sendStructuredError(
              res,
              400,
              "Please complete Step 1 (select required facilities, services, and payment modes) before proceeding to Step 2",
              step1FeatErrors,
            );
          }
        }

        if (
          req.body.hasWebsite !== undefined &&
          req.body.hasWebsite !== null
        ) {
          listing.hasWebsite =
            req.body.hasWebsite === "true" || req.body.hasWebsite === true;
        }
        if (req.body.websiteLink !== undefined) {
          listing.websiteLink = req.body.websiteLink || null;
        }
        if (listing.hasWebsite === false) {
          listing.websiteLink = null;
        }
        if (req.body.videoLink !== undefined) listing.videoLink = req.body.videoLink || null;
        listing.socialLinks = {
          facebook: req.body.facebook || null,
          instagram: req.body.instagram || null,
          twitter: req.body.twitter || null,
          linkedin: req.body.linkedin || null,
          youtube: req.body.youtube || null,
        };

        if (req.body.name !== undefined) listing.contactPersonName = req.body.name || null;
        if (req.body.email !== undefined) listing.email = req.body.email || null;
        const normalizeCc = (code) => {
          if (!code) return null;
          const s = String(code).trim();
          if (!s) return null;
          return s.startsWith("+") ? s : `+${s.replace(/\D/g, "")}`;
        };
        if (req.body.country_code !== undefined)
          listing.countryCode = normalizeCc(req.body.country_code) || "+971";
        if (req.body.mobile_number !== undefined)
          listing.mobileNumber = req.body.mobile_number || null;
        if (req.body.alt_country_code !== undefined)
          listing.altCountryCode = normalizeCc(req.body.alt_country_code);
        if (req.body.second_mobile_number !== undefined)
          listing.alternateMobileNumber = req.body.second_mobile_number || null;
        if (req.body.locality !== undefined) listing.locality = req.body.locality || null;
        if (req.body.city_id !== undefined) {
          if (req.body.city_id) {
            const cityConflict = await BusinessListing.findOne({
              businessName: buildCaseInsensitiveExactRegex(listing.businessName),
              city: req.body.city_id,
              isDeleted: false,
              _id: { $ne: listing._id },
            })
              .select("_id")
              .lean();
            if (cityConflict) {
              return sendStructuredError(
                res,
                409,
                "A listing with this business name already exists in this city",
                {
                  city_id:
                    "A listing with this business name already exists in this city",
                  contactCity:
                    "A listing with this business name already exists in this city",
                },
              );
            }
          }
          listing.city = req.body.city_id || null;
        }

        // Auto generate SEO metadata if needed
        const generatedSeo = await autoGenerateSeo({
          type: "business",
          title: listing.businessName,
          description: listing.description,
          categoryId: listing.category,
          cityId: listing.city,
          locality: listing.locality,
          existingSeo: listing.seo,
        });
        listing.seo = generatedSeo;
        break;
      }

      /* ── STEP 3 – MEDIA (NEW) OR LEGACY CONTACT ── */
      case 3: {
        const isMedia = req.files?.logo?.[0] || req.body.existing_logo || req.files?.images?.length > 0 || req.body.images;
        if (isMedia) {
          if (!isAdminOrEditor) {
            if (listing.stepCompleted < 2) {
              return errorData(
                res,
                400,
                false,
                "Please complete Step 1 and Step 2 before uploading images",
              );
            }
            const step1FeatErrors = await validateRequiredCategoryFeatures(
              listing.category,
              {
                facilities: listing.facilities,
                services: listing.services,
                courses: listing.courses,
                paymentModes: listing.paymentModes,
              },
            );
            if (Object.keys(step1FeatErrors).length > 0) {
              return sendStructuredError(
                res,
                400,
                "Please complete Step 1 (select required facilities, services, and payment modes) before uploading images",
                step1FeatErrors,
              );
            }
            if (
              !listing.contactPersonName ||
              !listing.email ||
              !listing.mobileNumber ||
              !listing.city ||
              !listing.locality
            ) {
              return errorData(
                res,
                400,
                false,
                "Please complete Step 2 (Contact & Social details) before uploading images",
              );
            }
          }

          const hasNewLogo = req.files?.logo?.[0];
          const hasExistingLogo = req.body.existing_logo;
          const hasNewImages = req.files?.images?.length > 0;
          let existingImages = req.body.images
            ? Array.isArray(req.body.images) ? req.body.images : [req.body.images]
            : [];
          existingImages = existingImages.filter((img) => typeof img === "string");

          const hasAnyImages = hasNewImages || existingImages.length > 0;
          if (!hasNewLogo && !hasExistingLogo) {
            return errorData(res, 400, false, "Please upload a logo");
          }
          if (!hasAnyImages) {
            return errorData(res, 400, false, "Please upload at least one image");
          }
          if (hasNewLogo) listing.logo = req.files.logo[0].path;
          else if (hasExistingLogo) listing.logo = hasExistingLogo;

          const newImages = hasNewImages ? req.files.images.map((img) => img.path) : [];
          listing.images = [...existingImages, ...newImages].slice(0, 10);
        } else {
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
          if (req.body.city_id) {
            const cityConflict = await BusinessListing.findOne({
              businessName: buildCaseInsensitiveExactRegex(listing.businessName),
              city: req.body.city_id,
              isDeleted: false,
              _id: { $ne: listing._id },
            })
              .select("_id")
              .lean();
            if (cityConflict) {
              return sendStructuredError(
                res,
                409,
                "A listing with this business name already exists in this city",
                {
                  city_id:
                    "A listing with this business name already exists in this city",
                  contactCity:
                    "A listing with this business name already exists in this city",
                },
              );
            }
          }
          listing.city = req.body.city_id || null;
        }
        break;
      }

      /* ── STEP 4 – PLAN & PUBLISH (NEW) OR LEGACY SEO ── */
      case 4: {
        if (req.body.plan_id) {
          if (listing.stepCompleted < 3) {
            return errorData(res, 400, false, "Please complete all previous steps before publishing");
          }
          if (!isAdminOrEditor) {
            const step1FeatErrors = await validateRequiredCategoryFeatures(
              listing.category,
              {
                facilities: listing.facilities,
                services: listing.services,
                courses: listing.courses,
                paymentModes: listing.paymentModes,
              },
            );
            if (Object.keys(step1FeatErrors).length > 0) {
              return sendStructuredError(
                res,
                400,
                "Please complete Step 1 (select required facilities, services, and payment modes) before publishing",
                step1FeatErrors,
              );
            }
            if (!listing.logo || !Array.isArray(listing.images) || listing.images.length === 0) {
              return errorData(
                res,
                400,
                false,
                "Please upload a logo and at least one image before publishing",
              );
            }
          }

          const selectedPlan = await Plan.findById(req.body.plan_id)
            .select("_id price slug name planType")
            .lean();
          if (!selectedPlan) {
            return errorData(res, 404, false, "Selected plan not found");
          }

          if (isFreePlanDoc(selectedPlan) && !isAdminOrEditor) {
            const alreadyUsedFree = await hasUserUsedFreeListing({
              userId: req.user.id,
              planType: "business",
              excludeListingId: listing._id,
            });
            if (alreadyUsedFree) {
              return errorData(
                res,
                403,
                false,
                "You have already used your 1 free listing. Please choose a paid plan to publish this listing.",
              );
            }
          }

          listing.plan = selectedPlan._id;
          listing.isPublished = true;
        } else {
          listing.seo = {
            title: req.body.seo_title || null,
            description: req.body.seo_description || null,
          };
        }
        break;
      }

      /* ── STEP 5 – MEDIA ── */
      case 5: {
        if (!isAdminOrEditor && listing.stepCompleted < 2) {
          return errorData(
            res,
            400,
            false,
            "Please complete previous steps before uploading images",
          );
        }
        const hasNewLogo = req.files?.logo?.[0];
        const hasExistingLogo = req.body.existing_logo;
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

        if (!hasNewLogo && !hasExistingLogo) {
          return errorData(res, 400, false, "Please upload a logo");
        }
        if (!hasAnyImages) {
          return errorData(res, 400, false, "Please upload at least one image");
        }

        // Handle logo
        if (hasNewLogo) {
          listing.logo = req.files.logo[0].path;
        } else if (hasExistingLogo) {
          listing.logo = hasExistingLogo; // keep existing
        }

        // Handle images — cap at 10 total
        const newImages = hasNewImages
          ? req.files.images.map((img) => img.path)
          : [];

        const combined = [...existingImages, ...newImages];
        listing.images = combined.slice(0, 10); // enforce max 10

        break;
      }

      /* ── STEP 6 – PLAN & PUBLISH ── */
      case 6: {
        if (listing.stepCompleted < 3) {
          return errorData(
            res,
            400,
            false,
            "Please complete all previous steps before publishing",
          );
        }
        const selectedPlan = req.body.plan_id
          ? await Plan.findById(req.body.plan_id)
              .select("_id price slug name planType")
              .lean()
          : null;
        if (!selectedPlan) {
          return errorData(res, 404, false, "Selected plan not found");
        }
        if (isFreePlanDoc(selectedPlan) && !isAdminOrEditor) {
          const alreadyUsedFree = await hasUserUsedFreeListing({
            userId: req.user.id,
            planType: "business",
            excludeListingId: listing._id,
          });
          if (alreadyUsedFree) {
            return errorData(
              res,
              403,
              false,
              "You have already used your 1 free listing. Please choose a paid plan to publish this listing.",
            );
          }
        }
        listing.plan = selectedPlan._id;
        listing.isPublished = true;
        break;
      }

      default:
        return errorData(res, 400, false, "Invalid step");
    }

    listing.stepCompleted = Math.max(listing.stepCompleted, Number(step));
    listing.status = "pending";
    listing.formUpdated = buildFormUpdatedMeta(actor, "business", step);
    await listing.save();

    (async () => {
      try {
        if (!listing.aiEmbedding?.length)
          await generateEmbeddingForListing(listing._id);
        await upsertCacheEntry(listing._id);
      } catch (err) {
        console.warn("AI embedding sync failed on status change:", err.message);
      }
    })();

    // 🔥 REBUILD SEARCH TEXT AFTER UPDATE

    const featureDocs = await Feature.find({
      _id: {
        $in: [
          ...listing.facilities,
          ...listing.services,
          ...listing.courses,
          ...listing.paymentModes,
        ],
      },
    }).select("name");

    const featureNames = featureDocs.map((f) => f.name);

    // category
    const categoryDoc = await Category.findById(listing.category);
    const categoryName = categoryDoc?.name?.toLowerCase() || "";

    // city
    // ✅ Fixed
    let cityName = "";
    let cityDoc = null;
    if (listing.city) {
      cityDoc = await CitiesSchema.findById(listing.city);
      cityName = cityDoc?.name || "";
    }
    listing.cityNameLower = cityName.toLowerCase(); // cityName already has the value
    listing.searchText = buildSearchText({
      businessName: listing.businessName,
      description: listing.description,
      categoryName,
      featureNames,
    });

    await listing.save();

    // ── Send submitted mail when step 6 is completed ──
    if (Number(step) === 6 || (Number(step) === 4 && listing.isPublished)) {
      try {
        // Populate category name if not already a string
        const categoryName =
          typeof listing.category === "object"
            ? listing.category?.name || ""
            : ""; // category is stored as ID — populate separately if needed

        // await sendListingSubmittedMail(
        //   listing.email,
        //   listing.contactPersonName || listing.businessName,
        //   listing.businessName,
        //   categoryName,
        //   new Date().toLocaleDateString("en-AE", {
        //     day: "numeric",
        //     month: "long",
        //     year: "numeric",
        //   }),
        //   `https://addressguru.ae/dashboard`,
        // );
        console.log(`✅ Submitted mail sent to ${listing.email}`);
      } catch (mailError) {
        console.warn("❌ Submitted mail failed:", mailError.message);
      }
    }

    return successData(res, 200, true, `Step ${step} saved successfully`, {
      id: listing._id,
      slug: listing.slug,
      stepCompleted: listing.stepCompleted,
    });
  } catch (error) {
    return handleListingControllerError(res, error, "Update listing step", {
      duplicateField: "business_name",
      duplicateMessage:
        "A listing with this business name already exists in this city",
    });
  }
};

// PUT /business-listings/:listingId/additional-fields
export const upsertAdditionalFields = async (req, res) => {
  try {
    const { listingId } = req.params;
    const { additional_fields = [], category_id } = req.body;

    const user = req.user?.id
      ? await User.findById(req.user.id).select("roles role").lean()
      : null;
    const userRoles = Array.isArray(user?.roles)
      ? user.roles.map(Number)
      : user?.role
        ? [Number(user.role)]
        : Array.isArray(req.user?.roles)
          ? req.user.roles.map(Number)
          : [];
    const isAdminOrEditor = userRoles.some((r) => [1, 2].includes(r));

    const isObjectId = mongoose.Types.ObjectId.isValid(listingId);
    const filter = {
      ...(isObjectId
        ? { $or: [{ _id: listingId }, { slug: listingId }] }
        : { slug: listingId }),
      ...(!isAdminOrEditor ? { isDeleted: false } : {}),
    };

    // ── Find listing ──
    const listing = await BusinessListing.findOne(filter);

    if (!listing) {
      return errorData(res, 404, false, "Listing not found");
    }

    // ── Ownership check ──
    if (
      listing.createdBy?.toString() !== req.user.id.toString() &&
      !isAdminOrEditor
    ) {
      return errorData(res, 403, false, "Forbidden");
    }

    // ── Optional: Validate category match ──
    if (category_id && listing.category.toString() !== category_id) {
      return errorData(res, 400, false, "Category mismatch");
    }

    // ── Parse safely ──
    const parsedAdditionalFields = parseJSON(additional_fields, []);

    // ── Validate using your existing helper ──
    const { errors, validated } = await validateAdditionalFields(
      Array.isArray(parsedAdditionalFields) ? parsedAdditionalFields : [],
    );

    if (errors.length) {
      return errorData(res, 400, false, "Validation failed", { errors });
    }

    // ── UPSERT LOGIC ──
    // Option 1: Replace completely (simplest & cleanest)
    listing.additionalFields = validated;

    // Option 2 (advanced): Merge with existing (uncomment if needed)
    /*
    const existingMap = new Map(
      (listing.additionalFields || []).map(f => [f.field_id.toString(), f])
    );

    for (const field of validated) {
      existingMap.set(field.field_id.toString(), field);
    }

    listing.additionalFields = Array.from(existingMap.values());
    */

    await listing.save();

    return successData(
      res,
      200,
      true,
      "Additional fields updated successfully",
      {
        listingId: listing._id,
        additionalFields: listing.additionalFields,
      },
    );
  } catch (error) {
    console.warn("Upsert additional fields error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── GET Features & Additional Fields by Category ─────────────────────────────
export const getFeaturesAndAdditionalFieldsByCategory = async (req, res) => {
  try {
    const { category_id } = req.params;
    const { subcategory_id, is_inside_form } = req.query;

    if (!category_id) {
      return errorData(res, 400, false, "Category id is required");
    }

    const featureFilter = {
      category: category_id,
      ...(subcategory_id && { subcategory: subcategory_id }),
    };

    const additionalFieldFilter = {
      category_id,
      is_deleted: false,
      ...(subcategory_id && { subcategory_id }),
      ...(is_inside_form !== undefined && {
        is_inside_form: is_inside_form === "true" ? true : { $ne: true }, // ✅ this is the fix
      }),
    };

    const [features, additionalFields, paymentModes] = await Promise.all([
      categoryFeatures
        .findOne(featureFilter)
        .populate("facilities", "name iconSvg _id")
        .populate("services", "name iconSvg _id")
        .populate("courses", "name iconSvg _id"),

      AdditionalField.find(additionalFieldFilter).sort({ createdAt: 1 }),

      // ✅ FIXED: isDeleted (camelCase) to match Feature schema
      Feature.find({
        type: "payment_mode",
        isDeleted: false,
      }).select("name iconSvg _id"),
    ]);

    const { facilities = [], services = [], courses = [] } = features || {};

    return successData(
      res,
      200,
      true,
      "Features and additional fields fetched successfully",
      {
        features: {
          facilities,
          services,
          courses,
        },
        payment_modes: paymentModes,
        additionalFields: additionalFields || [],
      },
    );
  } catch (error) {
    console.warn("Features and additional fields fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// - get feature and additional fields by category slug
export const getFeaturesAndAdditionalFieldsByCategorySlug = async (
  req,
  res,
) => {
  try {
    const { category_slug } = req.params;
    const { subcategory_slug } = req.query;

    if (!category_slug) {
      return errorData(res, 400, false, "Category slug is required");
    }

    // Step 1: Resolve category slug → _id
    const category = await Category.findOne({ slug: category_slug }).select(
      "_id",
    );
    if (!category) {
      return errorData(res, 404, false, "Category not found");
    }

    // Step 2: Optionally resolve subcategory slug → _id
    let subcategoryId = null;
    if (subcategory_slug) {
      const subcategory = await SubCategory.findOne({
        slug: subcategory_slug,
      }).select("_id");
      subcategoryId = subcategory?._id || null;
    }

    const featureFilter = {
      category: category._id,
      ...(subcategoryId && { subcategory: subcategoryId }),
    };

    const additionalFieldFilter = {
      category_id: category._id,
      is_deleted: false,
      ...(subcategoryId && { subcategory_id: subcategoryId }),
    };

    const [features, additionalFields, paymentModes] = await Promise.all([
      categoryFeatures
        .findOne(featureFilter)
        .populate("facilities", "name icon _id")
        .populate("services", "name icon _id")
        .populate("courses", "name icon _id"),
      AdditionalField.find(additionalFieldFilter).sort({ display_order: 1 }),
      Feature.find({ type: "payment_mode", isDeleted: false }).select(
        "name icon _id",
      ),
    ]);

    const { facilities = [], services = [], courses = [] } = features || {};

    return successData(
      res,
      200,
      true,
      "Features and additional fields fetched successfully",
      {
        features: { facilities, services, courses },
        payment_modes: paymentModes,
        additionalFields: additionalFields || [],
      },
    );
  } catch (error) {
    console.warn("Features and additional fields fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── Helper: check if requester is Admin (1) or Editor (2) ───────────────────
const isRequesterAdminOrEditor = async (req) => {
  const userRole = req.user?.role;
  const userRoles = Array.isArray(req.user?.roles)
    ? req.user.roles.map(Number)
    : userRole
      ? [Number(userRole)]
      : [];
  if (userRoles.some((r) => [1, 2].includes(r))) return true;

  const requesterId = req.user?.id || req.user?._id;
  if (!requesterId) return false;

  try {
    const dbUser = await User.findById(requesterId).select("roles role").lean();
    const dbRoles = Array.isArray(dbUser?.roles)
      ? dbUser.roles.map(Number)
      : dbUser?.role
        ? [Number(dbUser.role)]
        : [];
    return dbRoles.some((r) => [1, 2].includes(r));
  } catch {
    return false;
  }
};

// ─── GET ALL (paginated + filtered) ───────────────────────────────────────────
export const getAllListingsWithPaginationAndFilters = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    // ✅ DEBUG: Log what's actually coming in
    console.log("Query Params Received:", req.query);

    // Base filter — only non-deleted
    const filter = { isDeleted: false };

    // Optional filters from query params
    if (req.query.category_id) filter.category = req.query.category_id;
    if (req.query.sub_category_id)
      filter.subCategory = req.query.sub_category_id;
    if (req.query.city_id) filter.city = req.query.city_id;
    if (req.query.payment_mode_id) {
      const ids = req.query.payment_mode_id
        .split(",")
        .filter(Boolean)
        .map((id) => new mongoose.Types.ObjectId(id.trim())); // ✅ cast to ObjectId

      filter.paymentModes = { $in: ids };
    }

    if (req.query.is_published !== undefined)
      filter.isPublished = req.query.is_published === "true";
    if (req.query.is_verified !== undefined)
      filter.isVerified = req.query.is_verified === "true";

    if (req.query.provider) filter.provider = req.query.provider;
    if (req.query.isDeleted == "true") filter.isDeleted = true;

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
      total,
      totalAll,
      totalPending,
      totalApproved,
      totalRejected,
    ] = await Promise.all([
      BusinessListing.find(filter)
        .populate("category", "name")
        .populate("subCategory", "name")
        .populate("city", "name")
        .populate(
          "plan",
          "flags name slug theme planCode price displayOrder tableFeatures",
        )
        .populate("createdBy", "name")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      BusinessListing.countDocuments(filter),
      BusinessListing.countDocuments({ isDeleted: false }),
      BusinessListing.countDocuments({ isDeleted: false, status: "pending" }), // ✅
      BusinessListing.countDocuments({ isDeleted: false, status: "approved" }), // ✅
      BusinessListing.countDocuments({ isDeleted: false, status: "rejected" }), // ✅
    ]);

    const isAdminOrEditor = await isRequesterAdminOrEditor(req);
    const requesterId = req.user?.id || req.user?._id;
    const allIds = listings.map((l) => l._id);
    const allStatsMap = {};
    if (allIds.length > 0) {
      const statsData = await ListingStats.aggregate([
        { $match: { listingId: { $in: allIds } } },
        {
          $group: {
            _id: { listingId: "$listingId", type: "$type" },
            count: { $sum: 1 },
          },
        },
      ]);
      statsData.forEach((s) => {
        const lid = s._id.listingId.toString();
        if (!allStatsMap[lid]) allStatsMap[lid] = {};
        allStatsMap[lid][s._id.type] = s.count;
      });
    }
    listings.forEach((l) => {
      const s = allStatsMap[l._id.toString()] || {};
      const resolvedViews = Math.max(Number(l.views || 0), s.view || 0);
      l.statistics = {
        totalViews: resolvedViews,
        totalCalls: s.call || 0,
        totalWhatsapp: s.whatsapp || 0,
        websiteVisits: s.website_visit || 0,
        totalLeads: s.lead || 0,
        totalReviews: s.review || 0,
      };
      l.views = resolvedViews;

      const ownerId = l.createdBy?._id || l.createdBy;
      const isOwner =
        Boolean(requesterId && ownerId && String(ownerId) === String(requesterId));
      applyBusinessPlanGating(l, {
        bypassPublicPlanGate: isAdminOrEditor || isOwner,
      });
    });

    // ✅ Return empty array instead of 404 — better UX for filtered results
    return successData(res, 200, true, "Listings fetched successfully", {
      listings,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
      totalAll,
      statusCounts: {
        pending: totalPending,
        approved: totalApproved,
        rejected: totalRejected,
      },
    });
  } catch (error) {
    console.warn("Listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// get listings for website
// export const getListingsByCategoryAndCity = async (req, res) => {
//   try {
//     const { category_slug, city_slug } = req.params;
//     const {
//       page = 1,
//       limit = 10,
//       sort_by,
//       ag_verified,
//       facilities_id,
//       services_id,
//       courses_id,
//       payment_mode_id,
//       search,
//     } = req.query;

//     if (!category_slug) {
//       return errorData(res, 400, false, "Category slug is required");
//     }

//     const category = await Category.findOne({
//       slug: category_slug,
//       isDeleted: false,
//     });
//     if (!category) {
//       return errorData(res, 404, false, "Category not found");
//     }

//     const filter = {
//       category: category._id,
//       isDeleted: false,
//       status: "approved",
//     };

//     // City filter
//     if (city_slug && city_slug.toLowerCase().trim() !== "all-cities") {
//       const city = await CitiesSchema.findOne({
//         slug: city_slug,
//         deletedAt: null,
//       });
//       if (!city) {
//         return errorData(res, 404, false, "City not found");
//       }
//       filter.city = city._id;
//     }

//     // Search filter
//     if (search && search.trim()) {
//       filter.$or = [
//         { name: { $regex: search.trim(), $options: "i" } },
//         { description: { $regex: search.trim(), $options: "i" } },
//       ];
//     }

//     // AG Verified filter
//     if (ag_verified === "true") {
//       filter.ag_verified = true;
//     }

//     // Facilities filter
//     if (facilities_id) {
//       const ids = Array.isArray(facilities_id)
//         ? facilities_id
//         : facilities_id.split(",");
//       if (ids.length > 0) filter.facilities = { $in: ids };
//     }

//     // Services filter
//     if (services_id) {
//       const ids = Array.isArray(services_id)
//         ? services_id
//         : services_id.split(",");
//       if (ids.length > 0) filter.services = { $in: ids };
//     }

//     // Courses filter
//     if (courses_id) {
//       const ids = Array.isArray(courses_id)
//         ? courses_id
//         : courses_id.split(",");
//       if (ids.length > 0) filter.courses = { $in: ids };
//     }

//     // Payment mode filter
//     if (payment_mode_id) {
//       const ids = (
//         Array.isArray(payment_mode_id)
//           ? payment_mode_id
//           : payment_mode_id.split(",")
//       )
//         .filter(Boolean)
//         .map((id) => new mongoose.Types.ObjectId(id.trim()));

//       if (ids.length > 0) filter.paymentModes = { $in: ids };
//     }
//     // Sort
//     let sortOption = { createdAt: -1 }; // default: newest
//     if (sort_by === "oldest") sortOption = { createdAt: 1 };
//     else if (sort_by === "popular") sortOption = { views: -1 };
//     else if (sort_by === "rating_desc") sortOption = { rating: -1 };
//     else if (sort_by === "rating_asc") sortOption = { rating: 1 };

//     // Pagination
//     const pageNumber = Number(page);
//     const limitNumber = Number(limit);
//     const skip = (pageNumber - 1) * limitNumber;

//     const [listings, total] = await Promise.all([
//       BusinessListing.find(filter)
//         .select(
//           "businessName slug logo images businessAddress locality workingHours description " +
//             "category subCategory city countryCode mobileNumber " +
//             "facilities services courses paymentModes " +
//             "isVerified isPublished status createdAt",
//         )
//         .populate("category", "name slug seo")
//         .populate("subCategory", "name slug")
//         .populate("city", "name slug")
//         .populate("facilities", "name iconSvg") // ✅ only name + icon
//         .populate("services", "name iconSvg") // ✅ only name + icon
//         .populate("courses", "name iconSvg") // ✅ only name + icon
//         .populate("paymentModes", "name _id") // ✅ only what filter needs
//         .sort(sortOption)
//         .skip(skip)
//         .limit(limitNumber)
//         .lean(),
//       BusinessListing.countDocuments(filter),
//     ]);

//     const totalPages = Math.ceil(total / limitNumber);
//     const listingIds = listings.map((l) => l._id);

//     // ✅ Aggregate stats for the current page of listings
//     const statsData = await ListingStats.aggregate([
//       { $match: { listingId: { $in: listingIds } } },
//       {
//         $group: {
//           _id: { listingId: "$listingId", type: "$type" },
//           count: { $sum: 1 },
//         },
//       },
//     ]);

//     // Create a mapping for quick lookup
//     const statsMap = {};
//     statsData.forEach((s) => {
//       const lid = s._id.listingId.toString();
//       if (!statsMap[lid]) statsMap[lid] = {};
//       statsMap[lid][s._id.type] = s.count;
//     });

//     // ✅ Aggregate review stats (average rating and count)
//     const reviewStatsData = await ReviewListing.aggregate([
//       {
//         $match: {
//           listingId: { $in: listingIds },
//           status: "approved",
//           isDeleted: false,
//         },
//       },
//       {
//         $group: {
//           _id: "$listingId",
//           averageRating: { $avg: "$rating" },
//           reviewCount: { $sum: 1 },
//         },
//       },
//     ]);

//     const reviewStatsMap = {};
//     reviewStatsData.forEach((rs) => {
//       reviewStatsMap[rs._id.toString()] = rs;
//     });

//     // Attach stats to each listing
//     // Attach stats to each listing
//     listings.forEach((l) => {
//       const lid = l._id.toString();
//       const s = statsMap[lid] || {};
//       const rs = reviewStatsMap[lid] || {};

//       l.statistics = {
//         totalViews: s.view || 0,
//         totalCalls: s.call || 0,
//         websiteVisits: s.website_visit || 0,
//         totalLeads: s.lead || 0,
//         totalReviews: rs.reviewCount || 0,
//         averageRating: rs.averageRating
//           ? Number(rs.averageRating.toFixed(1))
//           : 0,
//       };
//       l.views = s.view || 0;

//       // ✅ ADD THESE 3 LINES RIGHT HERE
//       l.facilities = l.facilities?.slice(0, 5);
//       l.images = l.images?.slice(0, 5);
//       l.services = l.services?.slice(0, 5);
//     });

//     return successData(res, 200, true, "Listings fetched successfully", {
//       listings,
//       pagination: {
//         total,
//         page: pageNumber,
//         limit: limitNumber,
//         totalPages,
//         hasMore: pageNumber < totalPages,
//         nextPage: pageNumber < totalPages ? pageNumber + 1 : null,
//       },
//     });
//   } catch (error) {
//     console.warn("Listing fetch error:", error);
//     return errorData(res, 500, false, "Internal server error");
//   }
// };

export const getListingsByCategoryAndCity = async (req, res) => {
  try {
    const { category_slug, city_slug } = req.params;
    const {
      page = 1,
      limit = 10,
      sort_by,
      ag_verified,
      facilities_id,
      services_id,
      courses_id,
      payment_mode_id,
      additional_filters,
      search,
    } = req.query;

    if (!category_slug) {
      return errorData(res, 400, false, "Category slug is required");
    }

    const category = await Category.findOne({
      slug: category_slug,
      isDeleted: false,
    });
    if (!category) {
      return errorData(res, 404, false, "Category not found");
    }

    const filter = {
      category: category._id,
      isDeleted: false,
      status: "approved",
    };

    // City filter
    if (city_slug && city_slug.toLowerCase().trim() !== "all-cities") {
      const city = await CitiesSchema.findOne({
        slug: city_slug,
        deletedAt: null,
      });
      if (!city) {
        return errorData(res, 404, false, "City not found");
      }
      filter.city = city._id;
    }

    // Search filter
    if (search && search.trim()) {
      const searchRegex = { $regex: search.trim(), $options: "i" };
      filter.$or = [
        { businessName: searchRegex },
        { description: searchRegex },
        { about: searchRegex },
      ];
    }

    // AG Verified filter (approved listings are AG Verified)
    if (ag_verified === "true") {
      filter.status = "approved";
    }

    // Facilities filter
    if (facilities_id) {
      const ids = Array.isArray(facilities_id)
        ? facilities_id
        : facilities_id.split(",");
      const validIds = ids.filter(Boolean).map((id) => id.trim());
      if (validIds.length > 0) {
        filter.facilities = {
          $in: validIds.map((id) =>
            mongoose.Types.ObjectId.isValid(id)
              ? new mongoose.Types.ObjectId(id)
              : id,
          ),
        };
      }
    }

    // Services filter
    if (services_id) {
      const ids = Array.isArray(services_id)
        ? services_id
        : services_id.split(",");
      const validIds = ids.filter(Boolean).map((id) => id.trim());
      if (validIds.length > 0) {
        filter.services = {
          $in: validIds.map((id) =>
            mongoose.Types.ObjectId.isValid(id)
              ? new mongoose.Types.ObjectId(id)
              : id,
          ),
        };
      }
    }

    // Courses filter
    if (courses_id) {
      const ids = Array.isArray(courses_id)
        ? courses_id
        : courses_id.split(",");
      const validIds = ids.filter(Boolean).map((id) => id.trim());
      if (validIds.length > 0) {
        filter.courses = {
          $in: validIds.map((id) =>
            mongoose.Types.ObjectId.isValid(id)
              ? new mongoose.Types.ObjectId(id)
              : id,
          ),
        };
      }
    }

    // Payment mode filter
    if (payment_mode_id) {
      const ids = (
        Array.isArray(payment_mode_id)
          ? payment_mode_id
          : payment_mode_id.split(",")
      )
        .filter(Boolean)
        .map((id) => id.trim());

      if (ids.length > 0) {
        filter.paymentModes = {
          $in: ids.map((id) =>
            mongoose.Types.ObjectId.isValid(id)
              ? new mongoose.Types.ObjectId(id)
              : id,
          ),
        };
      }
    }

    // Additional fields filter
    if (additional_filters) {
      try {
        let parsed = additional_filters;
        if (typeof parsed === "string") {
          parsed = JSON.parse(decodeURIComponent(parsed));
        }

        if (Array.isArray(parsed) && parsed.length > 0) {
          const andConditions = [];

          parsed.forEach(({ field_id, values }) => {
            if (!field_id || !values || values.length === 0) return;

            const fieldIdStr = field_id.toString();

            andConditions.push({
              additionalFields: {
                $elemMatch: {
                  field_id: mongoose.Types.ObjectId.isValid(fieldIdStr)
                    ? new mongoose.Types.ObjectId(fieldIdStr)
                    : fieldIdStr,
                  value: {
                    $in: values.map((val) =>
                      typeof val === "string"
                        ? new RegExp(
                            `^${val.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
                            "i",
                          )
                        : val,
                    ),
                  },
                },
              },
            });
          });

          if (andConditions.length > 0) {
            filter.$and = filter.$and || [];
            filter.$and.push(...andConditions);
          }
        }
      } catch (error) {
        console.warn(
          "Invalid additional_filters:",
          error.message,
          "Value:",
          additional_filters,
        );
      }
    }

    // Pagination
    const pageNumber = Math.max(1, Number(page));
    const limitNumber = Math.min(50, Math.max(1, Number(limit)));
    const skip = (pageNumber - 1) * limitNumber;

    // Fetch lightweight listing metadata + plans so we can rank by active plan price
    // (most expensive paid plan first -> lesser -> free) and randomize within each tier
    const [plans, listingMeta] = await Promise.all([
      Plan.find().select("_id price slug name").lean(),
      BusinessListing.find(filter)
        .select("_id plan planStatus planExpiryDate paymentStatus createdAt views")
        .lean(),
    ]);

    const planMap = new Map(plans.map((p) => [p._id.toString(), p]));
    const now = new Date();

    const ranked = listingMeta.map((item) => {
      const planObj = item.plan ? planMap.get(item.plan.toString()) : null;
      const isExpired =
        item.planStatus === "expired" ||
        Boolean(item.planExpiryDate && new Date(item.planExpiryDate) < now);
      const isFreeSlug =
        planObj?.slug === "free-plan" ||
        planObj?.slug === "free" ||
        (typeof planObj?.name === "string" && /^free\b/i.test(planObj.name.trim()));
      const isPaidStatus =
        item.planStatus === "admin_assigned" ||
        item.planStatus === "role_free" ||
        item.paymentStatus === "paid" ||
        (item.planStatus === "active" && !isExpired);

      const rawPrice = Number(planObj?.price || 0);
      const tierPrice =
        !planObj || isExpired || isFreeSlug || (rawPrice <= 0 && !isPaidStatus)
          ? 0
          : rawPrice;

      return {
        id: item._id,
        tierPrice,
        createdAt: item.createdAt ? new Date(item.createdAt).getTime() : 0,
        views: Number(item.views || 0),
        rand: Math.random(),
      };
    });

    ranked.sort((a, b) => {
      if (b.tierPrice !== a.tierPrice) {
        return b.tierPrice - a.tierPrice;
      }
      if (sort_by === "oldest" || sort_by === "rating_asc") {
        return a.createdAt - b.createdAt;
      }
      if (sort_by === "popular") {
        return b.views - a.views;
      }
      if (sort_by === "rating_desc") {
        return b.createdAt - a.createdAt;
      }
      // Default: randomize within the same plan tier (and randomize all free listings)
      return a.rand - b.rand;
    });

    const total = ranked.length;
    const pageIds = ranked.slice(skip, skip + limitNumber).map((r) => r.id);

    const rawListings =
      pageIds.length > 0
        ? await BusinessListing.find({ _id: { $in: pageIds } })
            .select(
              "businessName slug logo images businessAddress locality workingHours description " +
                "category subCategory city countryCode mobileNumber websiteLink socialLinks createdBy " +
                "facilities services courses paymentModes additionalFields " +
                "isVerified isPublished status createdAt views plan planStatus planExpiryDate paymentStatus",
            )
            .populate("category", "name slug seo")
            .populate("subCategory", "name slug")
            .populate("city", "name slug")
            .populate("facilities", "name iconSvg")
            .populate("services", "name iconSvg")
            .populate("courses", "name iconSvg")
            .populate("paymentModes", "name _id")
            .populate(
              "plan",
              "flags name slug theme planCode price displayOrder tableFeatures",
            )
            .lean()
        : [];

    const listingById = new Map(rawListings.map((l) => [l._id.toString(), l]));
    const listings = pageIds
      .map((id) => listingById.get(id.toString()))
      .filter(Boolean);

    const totalPages = Math.ceil(total / limitNumber);
    const listingIds = listings.map((l) => l._id);

    // Aggregate stats
    const statsData = await ListingStats.aggregate([
      { $match: { listingId: { $in: listingIds } } },
      {
        $group: {
          _id: { listingId: "$listingId", type: "$type" },
          count: { $sum: 1 },
        },
      },
    ]);

    const statsMap = {};
    statsData.forEach((s) => {
      const lid = s._id.listingId.toString();
      if (!statsMap[lid]) statsMap[lid] = {};
      statsMap[lid][s._id.type] = s.count;
    });

    // Aggregate review stats
    const reviewStatsData = await ReviewListing.aggregate([
      {
        $match: {
          listingId: { $in: listingIds },
          status: "approved",
          isDeleted: false,
        },
      },
      {
        $group: {
          _id: "$listingId",
          averageRating: { $avg: "$rating" },
          reviewCount: { $sum: 1 },
        },
      },
    ]);

    const reviewStatsMap = {};
    reviewStatsData.forEach((rs) => {
      reviewStatsMap[rs._id.toString()] = rs;
    });

    // Aggregate room min prices
    const roomStatsData = await Room.aggregate([
      {
        $match: {
          businessListing: { $in: listingIds },
          isActive: true,
          isDeleted: false,
        },
      },
      {
        $group: {
          _id: "$businessListing",
          minPrice: { $min: "$price" },
        },
      },
    ]);

    const roomPriceMap = {};
    roomStatsData.forEach((rp) => {
      roomPriceMap[rp._id.toString()] = rp.minPrice;
    });

    // Attach stats + plan-gated fields
    const isAdminOrEditor = await isRequesterAdminOrEditor(req);
    const requesterId = req.user?.id || req.user?._id;
    listings.forEach((l) => {
      const lid = l._id.toString();
      const s = statsMap[lid] || {};
      const rs = reviewStatsMap[lid] || {};

      const resolvedViews = Math.max(Number(l.views || 0), s.view || 0);
      l.statistics = {
        totalViews: resolvedViews,
        totalCalls: s.call || 0,
        totalWhatsapp: s.whatsapp || 0,
        websiteVisits: s.website_visit || 0,
        totalLeads: s.lead || 0,
        totalReviews: rs.reviewCount || 0,
        averageRating: rs.averageRating
          ? Number(rs.averageRating.toFixed(1))
          : 0,
      };
      l.views = resolvedViews;

      // ── PLAN-BASED GATING (owner + admin/editor bypass) ─────────────────
      const isOwner =
        Boolean(requesterId && l.createdBy && String(l.createdBy) === String(requesterId));
      applyBusinessPlanGating(l, {
        bypassPublicPlanGate: isAdminOrEditor || isOwner,
      });
      if (!isAdminOrEditor && !isOwner) {
        delete l.createdBy;
      }

      // Starting price from rooms or additionalFields
      let startingPrice = roomPriceMap[lid] || null;
      if (!startingPrice && Array.isArray(l.additionalFields)) {
        const priceField = l.additionalFields.find((af) => {
          const label = (af.field_label || "").toLowerCase();
          return (
            af.field_type === "price" ||
            label.includes("price") ||
            label.includes("rate") ||
            label.includes("starting") ||
            label.includes("cost")
          );
        });
        if (priceField && priceField.value) {
          const parsed = parseFloat(
            String(priceField.value).replace(/[^0-9.]/g, ""),
          );
          if (!isNaN(parsed) && parsed > 0) {
            startingPrice = parsed;
          }
        }
      }
      l.startingPrice = startingPrice;
      // ──────────────────────────────────────────────────────────────────

      // Limit arrays
      l.facilities = l.facilities?.slice(0, 5);
      l.images = l.images?.slice(0, 5);
      l.services = l.services?.slice(0, 5);
    });

    return successData(res, 200, true, "Listings fetched successfully", {
      category,
      listings,
      pagination: {
        total,
        page: pageNumber,
        limit: limitNumber,
        totalPages,
        hasMore: pageNumber < totalPages,
        nextPage: pageNumber < totalPages ? pageNumber + 1 : null,
      },
    });
  } catch (error) {
    console.error("Listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── GET SINGLE BY SLUG ───────────────────────────────────────────────────────
export const getListingBySlug = async (req, res) => {
  try {
    const { slug } = req.params;
    if (!slug) return errorData(res, 400, false, "Listing slug is required");

    // Check if requester is Admin (role 1) or Editor (role 2)
    let isAdminOrEditor = false;
    const userRole = req.user?.role;
    const userRoles = Array.isArray(req.user?.roles)
      ? req.user.roles.map(Number)
      : userRole
        ? [Number(userRole)]
        : [];
    if (userRoles.some((r) => [1, 2].includes(r))) {
      isAdminOrEditor = true;
    } else if (req.user?.id || req.user?._id) {
      try {
        const dbUser = await User.findById(req.user.id || req.user._id)
          .select("roles role")
          .lean();
        const dbRoles = Array.isArray(dbUser?.roles)
          ? dbUser.roles.map(Number)
          : dbUser?.role
            ? [Number(dbUser.role)]
            : [];
        if (dbRoles.some((r) => [1, 2].includes(r))) {
          isAdminOrEditor = true;
        }
      } catch (e) {
        // Continue
      }
    }

    const isObjectId = mongoose.Types.ObjectId.isValid(slug);
    const filter = {
      ...(isObjectId ? { $or: [{ slug }, { _id: slug }] } : { slug }),
      ...(!isAdminOrEditor ? { isDeleted: false } : {}),
    };

    const listing = await BusinessListing.findOne(filter)
      .populate(
        "category",
        "name iconSvg slug seo imageLayout ctaButtonText enableBookingRooms",
      )
      .populate("subCategory", "name iconSvg slug")
      .populate("city", "name iconSvg slug")
      .populate(
        "additionalFields.field_id",
        "field_label field_type is_logo is_quickinfo is_description is_additional is_deleted is_active checkbox_items dropdown_items",
      )
      .populate("facilities", "name iconSvg")
      .populate("services", "name iconSvg")
      .populate("paymentModes", "name iconSvg")
      .populate("courses", "name iconSvg")
      .populate(
        "plan",
        "flags name slug theme planCode price displayOrder tableFeatures",
      )
      .lean();

    if (!listing) return errorData(res, 404, false, "Listing not found");

    const requesterId = req.user?.id || req.user?._id;
    const isOwner =
      requesterId &&
      listing.createdBy &&
      String(listing.createdBy) === String(requesterId);
    const isEditMode = req.query?.forEdit === "true";

    // Public/shared links to unapproved listings return 404,
    // while logged-in owner, admin, or editor can preview them.
    if (
      listing.status !== "approved" &&
      !isAdminOrEditor &&
      !isOwner
    ) {
      return errorData(res, 404, false, "Listing not found");
    }

    // Clean, validate and deduplicate additionalFields
    if (Array.isArray(listing.additionalFields)) {
      const seenLabels = new Set();
      const cleanedFields = [];

      for (let i = listing.additionalFields.length - 1; i >= 0; i--) {
        const item = listing.additionalFields[i];
        if (!item || !item.field_id) continue;
        if (
          item.field_id.is_deleted === true ||
          item.field_id.is_active === false
        )
          continue;

        const labelKey = (item.field_id.field_label || item.field_label || "")
          .trim()
          .toLowerCase();
        if (seenLabels.has(labelKey)) continue;

        let val = item.value;
        if (item.field_type === "checkbox" && Array.isArray(val)) {
          if (
            item.field_id.checkbox_items &&
            item.field_id.checkbox_items.length > 0
          ) {
            const allowed = new Set(item.field_id.checkbox_items);
            val = val.filter((v) => allowed.has(v));
          }
          if (!val || val.length === 0) continue;
        } else if (item.field_type === "dropdown") {
          if (
            item.field_id.dropdown_items &&
            item.field_id.dropdown_items.length > 0
          ) {
            if (!item.field_id.dropdown_items.includes(val)) {
              continue;
            }
          }
        }

        seenLabels.add(labelKey);
        cleanedFields.unshift({
          ...item,
          value: val,
        });
      }
      listing.additionalFields = cleanedFields;
    }

    // ── PLAN-BASED FEATURE GATING ──────────────────────────────────────────
    // Logged-in owner (for their own listing) and admin/editor always see all fields.
    const bypassPublicPlanGate = isAdminOrEditor || isOwner;

    applyBusinessPlanGating(listing, { bypassPublicPlanGate });
    // ─────────────────────────────────────────────────────────────────────

    const aggregatedStats = await ListingStats.aggregate([
      { $match: { listingId: listing._id } },
      { $group: { _id: "$type", count: { $sum: 1 } } },
    ]);

    const statsMap = { view: 0, call: 0, whatsapp: 0, website_visit: 0, lead: 0, review: 0 };
    aggregatedStats.forEach((s) => {
      statsMap[s._id] = s.count;
    });

    const resolvedSlugViews = Math.max(Number(listing.views || 0), statsMap.view || 0);
    listing.views = resolvedSlugViews;
    listing.statistics = {
      totalViews: resolvedSlugViews,
      totalCalls: statsMap.call || 0,
      totalWhatsapp: statsMap.whatsapp || 0,
      totalLeads: statsMap.lead || 0,
      websiteVisits: statsMap.website_visit || 0,
    };

    const reviews = await ReviewListing.find({
      listingId: listing._id,
      status: "approved",
      isDeleted: false,
    })
      .select("-email -ipAddress -userAgent")
      .sort({ createdAt: -1 })
      .populate("reviewer", "name avatar");

    const reviewCount = reviews.length;
    const averageRating =
      reviewCount > 0
        ? reviews.reduce((acc, r) => acc + r.rating, 0) / reviewCount
        : 0;

    listing.statistics.totalReviews = reviewCount;
    listing.statistics.averageRating = Number(averageRating.toFixed(1));
    listing.reviews = reviews;
    listing.views = resolvedSlugViews;

    const groupedFields = {
      logo: [],
      quickinfo: [],
      description: [],
      additional: [],
    };
    listing.additionalFields.forEach((field) => {
      const loc = field.field_id;
      if (loc?.is_logo) groupedFields.logo.push(field);
      else if (loc?.is_quickinfo) groupedFields.quickinfo.push(field);
      else if (loc?.is_description) groupedFields.description.push(field);
      else groupedFields.additional.push(field);
    });
    listing.groupedFields = groupedFields;

    return successData(res, 200, true, "Listing fetched successfully", listing);
  } catch (error) {
    console.warn("Listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// get listing by user
export const getListingByUser = async (req, res) => {
  console.log("req.user get listing by user", req.user);
  try {
    const id = req.user.id;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const [
      listings,
      total,
      pendingCount,
      approvedCount,
      rejectedCount,
      publishedCount,
      verifiedCount,
    ] = await Promise.all([
      BusinessListing.find({
        createdBy: id,
        isDeleted: false,
      })
        .populate("category", "name iconSvg")
        .populate("subCategory", "name")
        .populate("city", "name")
        .populate("plan", "name")
        .populate("createdBy", "name email phone avatar") // optional: show owner info
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      BusinessListing.countDocuments({
        createdBy: id,
        isDeleted: false,
      }),
      BusinessListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        status: "pending",
      }),
      BusinessListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        status: "approved",
      }),
      BusinessListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        status: "rejected",
      }),
      BusinessListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        isPublished: true,
      }),
      BusinessListing.countDocuments({
        createdBy: id,
        isDeleted: false,
        isVerified: true,
      }),
    ]);

    const listingIds = listings.map((l) => l._id);

    // ✅ Aggregate stats for the user's listings
    const [statsData, reviewStatsData] = await Promise.all([
      ListingStats.aggregate([
        { $match: { listingId: { $in: listingIds } } },
        {
          $group: {
            _id: { listingId: "$listingId", type: "$type" },
            count: { $sum: 1 },
          },
        },
      ]),
      ReviewListing.aggregate([
        {
          $match: {
            listingId: { $in: listingIds },
            status: "approved",
            isDeleted: false,
          },
        },
        {
          $group: {
            _id: "$listingId",
            averageRating: { $avg: "$rating" },
            reviewCount: { $sum: 1 },
          },
        },
      ]),
    ]);

    // Create mappings for quick lookup
    const statsMap = {};
    statsData.forEach((s) => {
      const lid = s._id.listingId.toString();
      if (!statsMap[lid]) statsMap[lid] = {};
      statsMap[lid][s._id.type] = s.count;
    });

    const reviewStatsMap = {};
    reviewStatsData.forEach((rs) => {
      reviewStatsMap[rs._id.toString()] = rs;
    });

    // Attach stats to each listing
    listings.forEach((l) => {
      const lid = l._id.toString();
      const s = statsMap[lid] || {};
      const rs = reviewStatsMap[lid] || {};

      const resolvedUserViews = Math.max(Number(l.views || 0), s.view || 0);
      l.statistics = {
        totalViews: resolvedUserViews,
        totalCalls: s.call || 0,
        totalWhatsapp: s.whatsapp || 0,
        websiteVisits: s.website_visit || 0,
        totalLeads: s.lead || 0,
        totalReviews: rs.reviewCount || 0,
        averageRating: rs.averageRating
          ? Number(rs.averageRating.toFixed(1))
          : 0,
      };
      // Keep backward compatibility
      l.views = resolvedUserViews;
    });

    // Only return 404 if it's the first page and absolutely no listings exist.
    // If it's page 2+ and empty, frontend pagination usually expects an empty array rather than a 404 error.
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
    console.warn("Listing fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── SOFT DELETE ──────────────────────────────────────────────────────────────
export const deleteListing = async (req, res) => {
  try {
    const { slug } = req.params;
    if (!slug) return errorData(res, 400, false, "Slug is required");

    const listing = await BusinessListing.findOne({
      slug,
      isDeleted: false,
    });
    if (!listing) return errorData(res, 404, false, "Listing not found");

    // Ownership check (Admins are allowed to delete any listing)
    const user = req.user?.id ? await User.findById(req.user.id) : null;
    const isAdmin = user?.roles?.includes(1) || false;

    if (
      listing.createdBy &&
      listing.createdBy.toString() !== req.user.id.toString() &&
      !isAdmin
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
      `${APP_BASE_URL}/${listing.slug}`,
      "URL_DELETED",
    );

    // Update User statistics
    if (listing.createdBy) {
      await User.findByIdAndUpdate(listing.createdBy, {
        $inc: {
          statistics_activeListings: -1,
          statistics_totalListings: -1,
        },
      });
    }

    return successData(res, 200, true, "Listing deleted successfully", {
      id: listing._id,
    });
  } catch (error) {
    console.warn("Listing delete error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

export const updateListingStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, rejectionReason, adminNote } = req.body;
    const adminId = req.user.id;
    console.log("i am hit 200", adminId);

    // ── Validate status value ───────────────────────────────────────────────
    if (!["approved", "rejected", "unapproved"].includes(status)) {
      return res.status(400).json({
        success: false,
        message:
          "Status must be either 'approved' or 'rejected' or 'unapproved'",
      });
    }

    // ── Rejection must have a reason ────────────────────────────────────────
    if (status === "rejected" && !rejectionReason?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required when rejecting a listing",
      });
    }

    // ── Find the listing ────────────────────────────────────────────────────
    const listing = await BusinessListing.findById(id)
      .populate("category", "name")
      .populate("createdBy", "name email mobileNumber phoneNumber countryCode");
    if (!listing) {
      return res.status(404).json({
        success: false,
        message: "Listing not found",
      });
    }

    // ── Update fields based on status ───────────────────────────────────────
    listing.status = status;

    if (status === "approved") {
      listing.approvedBy = adminId;
      listing.rejectedBy = null;
      listing.rejectionReason = null;
      listing.adminNote = null;
      console.log("i am hit approved");
      googleIndexingService.notify(
        `${APP_BASE_URL}/${listing.slug}`,
        "URL_UPDATED",
      );
    }

    if (status === "rejected") {
      listing.rejectedBy = adminId;
      listing.rejectionReason = rejectionReason.trim();
      listing.adminNote = adminNote?.trim() || null;
      listing.approvedBy = null;
      console.log("i am hit rejected");
      googleIndexingService.notify(
        `${APP_BASE_URL}/${listing.slug}`,
        "URL_DELETED",
      );
    }

    if (status === "unapproved") {
      listing.status = "pending";
      listing.approvedBy = null;
      listing.rejectedBy = null;
      listing.rejectionReason = null;
      listing.adminNote = null;
      console.log("i am hit unapproved");
      googleIndexingService.notify(
        `${APP_BASE_URL}/${listing.slug}`,
        "URL_DELETED",
      );
    }

    await listing.save();

    // ── Send mail & notification ────────────────────────────────────────────
    if (status !== "unapproved") {
      const shouldSendEmail = req.body.sendEmail !== false;
      const shouldSendWhatsapp =
        req.body.sendWhatsapp === true || !!req.body.whatsappMessage;

      if (shouldSendEmail) {
        try {
          await sendApprovedAndRejectedListingMail(
            listing.email || listing.createdBy?.email,
            listing.contactPersonName ||
              listing.createdBy?.name ||
              listing.businessName,
            status,
            status === "rejected" ? rejectionReason.trim() : null,
            {
              businessName: listing.businessName,
              category: listing.category?.name || "Business",
              listingUrl: `https://addressguru.ae/${listing.slug}`,
              previewLink: `https://addressguru.ae/${listing.slug}`,
              dashboardUrl: `https://addressguru.ae/dashboard`,
              adminNote:
                status === "rejected" ? adminNote?.trim() || null : null,
            },
          );
          console.log(
            `✅ Mail sent to ${listing.email || listing.createdBy?.email} for status: ${status}`,
          );
        } catch (mailError) {
          console.warn("❌ Mail send failed:", mailError.message);
        }
      }

      // ── Send WhatsApp Message ──
      if (shouldSendWhatsapp) {
        try {
          const phone =
            req.body.whatsappPhone ||
            listing.mobileNumber ||
            listing.alternateMobileNumber ||
            listing.createdBy?.mobileNumber ||
            listing.createdBy?.phoneNumber;
          const rawCc = String(
            req.body.whatsappCountryCode ||
              listing.countryCode ||
              listing.createdBy?.countryCode ||
              "+971",
          ).trim();
          const countryCode = rawCc.startsWith("+")
            ? rawCc
            : `+${rawCc.replace(/\D/g, "")}`;
          const recipientName =
            listing.contactPersonName ||
            listing.createdBy?.name ||
            listing.businessName ||
            "Valued Partner";
          const categoryName = listing.category?.name || "Business";
          const listingUrl = `https://addressguru.ae/${listing.slug}`;
          const dashboardUrl = `https://addressguru.ae/dashboard`;

          let text = req.body.whatsappMessage;
          if (!text) {
            if (status === "approved") {
              text = `Hello *${recipientName}*, 🎉 Congratulations! Your business listing *${listing.businessName}* has been approved and is now live on AddressGuru UAE.\n\n📍 *Listing Details:*\n• *Title:* ${listing.businessName}\n• *Category:* ${categoryName}\n• *Live URL:* ${listingUrl}\n\nYou can manage your listing anytime from your dashboard:\n👉 ${dashboardUrl}\n\nThank you for choosing AddressGuru UAE!`;
            } else if (status === "rejected") {
              const reasonText = rejectionReason
                ? rejectionReason.trim()
                : "Details need revision";
              const noteText = adminNote
                ? `\n\n📝 *Admin Note:*\n${adminNote.trim()}`
                : "";
              text = `Hello *${recipientName}*, Thank you for submitting *${listing.businessName}* on AddressGuru UAE. Our team reviewed your listing, but it requires updates before approval.\n\n⚠️ *Reason for Rejection:*\n${reasonText}${noteText}\n\nPlease log in to your dashboard to make the necessary changes and resubmit:\n👉 ${dashboardUrl}\n\nNeed help? Contact support@addressguru.ae`;
            }
          }

          if (phone && text) {
            if (req.body.mediaUrl) {
              await sendMediaMessage({
                to: phone,
                text,
                countryCode,
                mediaUrl: req.body.mediaUrl,
                messageType: req.body.mediaType,
              });
            } else {
              await sendTextMessage({ to: phone, text, countryCode });
            }
            console.log(`✅ WhatsApp ${status} message sent to ${phone}`);
          } else {
            console.warn(
              `⚠️ WhatsApp message not sent: phone (${phone}) or text is missing`,
            );
          }
        } catch (waErr) {
          console.warn(
            "❌ WhatsApp send failed in updateListingStatus:",
            waErr.message,
          );
        }
      }

      try {
        if (listing.createdBy) {
          const title =
            status === "approved"
              ? "Listing Approved 🎉"
              : "Listing Rejected ❌";
          const body =
            status === "approved"
              ? `Congratulations! Your business listing "${listing.businessName}" has been successfully approved.`
              : `We're sorry, your business listing "${listing.businessName}" was rejected. ${rejectionReason ? "Reason: " + rejectionReason.trim() : ""}`;

          await sendPushNotification(listing.createdBy, title, body, {
            type: "BUSINESS_LISTING_STATUS",
            listingId: listing._id.toString(),
            status: status,
          });
        }
      } catch (pushErr) {
        console.warn("❌ Push notification failed:", pushErr.message);
      }
    }

    // Populate for response
    await listing.populate("approvedBy rejectedBy", "name email");

    return res.status(200).json({
      success: true,
      message: `Listing ${status} successfully`,
      data: {
        _id: listing._id,
        businessName: listing.businessName,
        status: listing.status,
        approvedBy: listing.approvedBy,
        rejectedBy: listing.rejectedBy,
        rejectionReason: listing.rejectionReason,
        adminNote: listing.adminNote,
      },
    });
  } catch (error) {
    console.log("error", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

//get all approved listings
export const getApprovedListings = async (req, res) => {
  try {
    const listings = await BusinessListing.find({
      status: "approved",
      isDeleted: false,
    })
      .populate(
        "plan",
        "flags name slug theme planCode price displayOrder tableFeatures",
      )
      .lean();

    const isAdminOrEditor = await isRequesterAdminOrEditor(req);
    const requesterId = req.user?.id || req.user?._id;
    listings.forEach((l) => {
      const isOwner = Boolean(
        requesterId && l.createdBy && String(l.createdBy) === String(requesterId),
      );
      applyBusinessPlanGating(l, {
        bypassPublicPlanGate: isAdminOrEditor || isOwner,
      });
    });

    return successData(
      res,
      200,
      true,
      "Approved listings fetched successfully",
      listings,
    );
  } catch (error) {
    console.warn("Approved listings fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// sendBusinessDigestMail controller
export const sendBusinessDigestMail = async (req, res) => {
  try {
    const { email, name, category_slug } = req.body;

    if (!email || !name || !category_slug) {
      return errorData(
        res,
        400,
        false,
        "Email, name and category_slug are required",
      );
    }

    const categoryDoc = await Category.findOne({
      slug: category_slug,
      isDeleted: false,
    });
    if (!categoryDoc) {
      return errorData(res, 404, false, "Category not found");
    }

    const listings = await BusinessListing.find({
      isDeleted: false,
      status: "approved",
      category: categoryDoc._id,
    })
      .populate("category", "name")
      .sort({ createdAt: 1 })
      .limit(10)
      .lean();

    if (!listings.length) {
      return errorData(
        res,
        404,
        false,
        "No approved listings found for this category",
      );
    }

    const businesses = listings.map((l) => {
      const phone = l.mobileNumber
        ? `${l.countryCode || ""}${l.mobileNumber}`.trim()
        : null;
      const listingEmail = l.email || null;
      return {
        businessName: l.businessName || "NA",
        businessAddress: l.businessAddress || "NA",
        slug: l.slug || "",
        category: l.category?.name || "NA",
        contactPerson: l.contactPersonName || "NA",
        phone: phone || "NA",
        phoneIsNA: !phone,
        listingEmail: listingEmail || "NA",
        emailIsNA: !listingEmail,
        logoUrl: l.logo || null,
        initial: l.businessName ? l.businessName.charAt(0).toUpperCase() : "B",
      };
    });

    // ── Fire mail & log result ─────────────────────────────────────────────
    let mailStatus = "sent";
    let failureReason = null;

    try {
      await sendTopBusinessesDigestMail(
        email,
        name,
        categoryDoc.name,
        businesses,
      );
      console.log(
        `✅ Digest mail sent to ${email} for category: ${categoryDoc.name}`,
      );
    } catch (mailError) {
      mailStatus = "failed";
      failureReason = mailError.message;
      console.warn("❌ Mail send failed:", mailError.message);
    }

    // ── Save log regardless of mail success/failure ────────────────────────
    await DigestMailLog.create({
      sentTo: email,
      recipientName: name,
      categorySlug: category_slug,
      categoryName: categoryDoc.name,
      categoryId: categoryDoc._id,
      listingsCount: businesses.length,
      listingsSent: listings.map((l) => ({
        businessName: l.businessName || null,
        slug: l.slug || null,
        contactPerson: l.contactPersonName || null,
        phone: l.mobileNumber
          ? `${l.countryCode || ""}${l.mobileNumber}`.trim()
          : null,
        email: l.email || null,
        logoUrl: l.logo || null,
        listingRef: l._id,
      })),
      status: mailStatus,
      failureReason: failureReason,
      sentBy: req.user?.id || null,
    });

    if (mailStatus === "failed") {
      return errorData(res, 500, false, "Mail sending failed", {
        reason: failureReason,
      });
    }

    return successData(res, 200, true, "Digest email sent successfully", {
      sentTo: email,
      category: categoryDoc.name,
      listingsCount: businesses.length,
    });
  } catch (error) {
    console.warn("❌ sendBusinessDigestMail error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// ─── PUBLISH LISTING BY USER/ADMIN ───────────────────────────────────────────
export const publishListing = async (req, res) => {
  try {
    const { identifier } = req.params;
    const isObjectId = identifier.match(/^[0-9a-fA-F]{24}$/);

    const listing = await BusinessListing.findOne({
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
    //   googleIndexingService.notify(`${APP_BASE_URL}/${listing.slug}`, "URL_UPDATED");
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

    const listing = await BusinessListing.findOne({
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
    //   googleIndexingService.notify(`${APP_BASE_URL}/${listing.slug}`, "URL_DELETED");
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

// admin listings
export const getAdminCompletedListings = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    const {
      search,
      status,
      provider,
      city_id,
      category_id,
      sortBy = "createdAt",
      order = "desc",
      viewType = "completed",
      leadStatus, // "hot" | "warm" | "cold" | "new"
      followUpFilter, // "overdue" | "today" | "tomorrow" | "this_week" | "no_followup"
      onlineUsers,
      role, // creator role: 1 (Admin), 2 (Editor), 3 (Agent), 4 (BDE), 5 (User)
      planFilter, // "all" | "paid" | "free" | "admin_assigned" | "expired"
      includeAnalytics,
    } = req.query;

    const filter = {};

    // ── viewType ─────────────────────────────────────────────────────────────
    if (viewType === "completed") {
      filter.$or = [{ isPublished: true }, { stepCompleted: { $gte: 4 } }];
      filter.isDeleted = false;
    } else if (viewType === "incomplete") {
      filter.isPublished = { $ne: true };
      filter.stepCompleted = { $lt: 4 };
      filter.isDeleted = false;
    } else if (viewType === "deleted") {
      filter.isDeleted = true;
    }

    // ── basic filters ─────────────────────────────────────────────────────────
    if (status && status !== "all") filter.status = status;
    if (provider) filter.provider = provider;
    if (city_id) filter.city = city_id;
    if (category_id) filter.category = category_id;

    // ── plan filter ──────────────────────────────────────────────────────────
    const needPaidPlanIds =
      (planFilter && planFilter !== "all") || includeAnalytics === "true";
    const paidPlanIds = needPaidPlanIds
      ? await Plan.distinct("_id", { price: { $gt: 0 } })
      : [];

    if (planFilter && planFilter !== "all") {
      filter.$and = filter.$and || [];
      if (planFilter === "paid") {
        filter.$and.push({
          $or: [
            { planStatus: "active" },
            { paymentStatus: "paid" },
            {
              plan: { $in: paidPlanIds },
              planStatus: {
                $nin: ["admin_assigned", "expired", "free", "role_free"],
              },
            },
          ],
        });
      } else if (planFilter === "admin_assigned") {
        filter.$and.push({ planStatus: "admin_assigned" });
      } else if (planFilter === "expired") {
        filter.$and.push({ planStatus: "expired" });
      } else if (planFilter === "free") {
        filter.$and.push({
          planStatus: { $nin: ["active", "admin_assigned", "expired"] },
          paymentStatus: { $ne: "paid" },
          $or: [{ plan: { $nin: paidPlanIds } }, { plan: null }],
        });
      }
    }

    // ── lead status filter ────────────────────────────────────────────────────
    if (leadStatus && leadStatus !== "all") {
      filter.leadStatus = leadStatus;
    }

    // ── role and online users filter ──────────────────────────────────────────
    const userQuery = {};
    if (onlineUsers === "true") {
      userQuery.isOnline = true;
    }
    if (role && role !== "all") {
      const roleNum = Number(role);
      if (!isNaN(roleNum)) {
        userQuery.$or = [{ roles: roleNum }, { role: roleNum }];
      }
    }
    if (Object.keys(userQuery).length > 0) {
      const matchedUserIds = await User.distinct("_id", userQuery);
      filter.createdBy = { $in: matchedUserIds };
    }

    // ── search ────────────────────────────────────────────────────────────────
    if (search) {
      const regex = new RegExp(search, "i");
      filter.$or = [
        { businessName: regex },
        { email: regex },
        { mobileNumber: regex },
        { slug: regex },
        { businessAddress: regex },
      ];
    }

    // ── follow-up date filter ─────────────────────────────────────────────────
    if (followUpFilter && followUpFilter !== "all") {
      const now = new Date();

      const startOfToday = new Date(now);
      startOfToday.setHours(0, 0, 0, 0);

      const endOfToday = new Date(now);
      endOfToday.setHours(23, 59, 59, 999);

      const startOfTomorrow = new Date(startOfToday);
      startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);

      const endOfTomorrow = new Date(startOfTomorrow);
      endOfTomorrow.setHours(23, 59, 59, 999);

      const endOfWeek = new Date(startOfToday);
      endOfWeek.setDate(endOfWeek.getDate() + 7);

      // base match — always filter by module and not deleted
      const followUpMatch = {
        module: "BusinessListing",
        isDeleted: false,
        nextFollowUpDate: { $ne: null },
      };

      if (followUpFilter === "overdue") {
        followUpMatch.nextFollowUpDate = { $lt: startOfToday };
      } else if (followUpFilter === "today") {
        followUpMatch.nextFollowUpDate = {
          $gte: startOfToday,
          $lte: endOfToday,
        };
      } else if (followUpFilter === "tomorrow") {
        followUpMatch.nextFollowUpDate = {
          $gte: startOfTomorrow,
          $lte: endOfTomorrow,
        };
      } else if (followUpFilter === "this_week") {
        followUpMatch.nextFollowUpDate = {
          $gte: startOfToday,
          $lte: endOfWeek,
        };
      }

      if (followUpFilter === "no_followup") {
        // listings that have NEVER had a follow-up logged
        const listingsWithFollowUp = await FollowUp.distinct("listing", {
          module: "BusinessListing",
          isDeleted: false,
        });
        filter._id = { $nin: listingsWithFollowUp };
      } else {
        // get latest follow-up per listing, pick only those matching the date range
        const matchingIds = await FollowUp.aggregate([
          {
            $match: {
              module: "BusinessListing",
              isDeleted: false,
              nextFollowUpDate: { $ne: null },
            },
          },
          { $sort: { listing: 1, createdAt: -1 } },
          {
            $group: {
              _id: "$listing",
              latestFollowUpDate: { $first: "$nextFollowUpDate" },
            },
          },
          {
            $match: {
              latestFollowUpDate: followUpMatch.nextFollowUpDate,
            },
          },
          { $project: { _id: 1 } },
        ]);

        filter._id = { $in: matchingIds.map((r) => r._id) };
      }
    }

    // ── sort ──────────────────────────────────────────────────────────────────
    const sortOrder = order === "asc" ? 1 : -1;

    // ── statusCounts — viewType only, no status filter ────────────────────────
    const baseFilter = { ...filter };
    delete baseFilter.status;

    // ── optional full-DB analytics aggregation ───────────────────────────────
    let analyticsPromise = Promise.resolve(null);
    if (includeAnalytics === "true") {
      const fourteenDaysAgo = new Date();
      fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 13);
      fourteenDaysAgo.setHours(0, 0, 0, 0);

      const isPaidExpr = {
        $or: [
          { $eq: ["$planStatus", "active"] },
          { $eq: ["$paymentStatus", "paid"] },
          {
            $and: [
              { $in: ["$plan", paidPlanIds] },
              {
                $not: {
                  $in: [
                    "$planStatus",
                    ["admin_assigned", "expired", "free", "role_free"],
                  ],
                },
              },
            ],
          },
        ],
      };

      analyticsPromise = BusinessListing.aggregate([
        {
          $match: {
            isDeleted: false,
            $or: [{ isPublished: true }, { stepCompleted: { $gte: 4 } }],
          },
        },
        {
          $facet: {
            planCounts: [
              {
                $project: {
                  planCat: {
                    $cond: [
                      isPaidExpr,
                      "paid",
                      {
                        $cond: [
                          { $eq: ["$planStatus", "admin_assigned"] },
                          "adminAssigned",
                          {
                            $cond: [
                              { $eq: ["$planStatus", "expired"] },
                              "expired",
                              "free",
                            ],
                          },
                        ],
                      },
                    ],
                  },
                },
              },
              { $group: { _id: "$planCat", count: { $sum: 1 } } },
            ],
            roleCounts: [
              {
                $lookup: {
                  from: "users",
                  localField: "createdBy",
                  foreignField: "_id",
                  as: "creator",
                },
              },
              {
                $project: {
                  roles: {
                    $ifNull: [{ $arrayElemAt: ["$creator.roles", 0] }, []],
                  },
                },
              },
              {
                $project: {
                  roleLabel: {
                    $cond: [
                      { $in: [1, "$roles"] },
                      "Admin",
                      {
                        $cond: [
                          { $in: [2, "$roles"] },
                          "Editor",
                          {
                            $cond: [{ $in: [3, "$roles"] }, "Agent", "User"],
                          },
                        ],
                      },
                    ],
                  },
                },
              },
              { $group: { _id: "$roleLabel", count: { $sum: 1 } } },
            ],
            leadCounts: [
              {
                $group: {
                  _id: { $toLower: { $ifNull: ["$leadStatus", "new"] } },
                  count: { $sum: 1 },
                },
              },
            ],
            trend14Days: [
              { $match: { createdAt: { $gte: fourteenDaysAgo } } },
              {
                $project: {
                  day: {
                    $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
                  },
                  isPaid: { $cond: [isPaidExpr, 1, 0] },
                },
              },
              {
                $group: {
                  _id: "$day",
                  total: { $sum: 1 },
                  paid: { $sum: "$isPaid" },
                },
              },
              { $sort: { _id: 1 } },
            ],
            paidPlanBreakdown: [
              {
                $match: {
                  $or: [
                    { planStatus: "active" },
                    { paymentStatus: "paid" },
                    { planStatus: "admin_assigned" },
                    { plan: { $in: paidPlanIds } },
                  ],
                },
              },
              {
                $lookup: {
                  from: "plans",
                  localField: "plan",
                  foreignField: "_id",
                  as: "planDoc",
                },
              },
              {
                $project: {
                  planName: {
                    $ifNull: [
                      { $arrayElemAt: ["$planDoc.name", 0] },
                      "Unknown Plan",
                    ],
                  },
                  planPrice: {
                    $ifNull: [{ $arrayElemAt: ["$planDoc.price", 0] }, 0],
                  },
                  isPaid: { $cond: [isPaidExpr, 1, 0] },
                  isAdminAssigned: {
                    $cond: [{ $eq: ["$planStatus", "admin_assigned"] }, 1, 0],
                  },
                },
              },
              {
                $group: {
                  _id: "$planName",
                  price: { $first: "$planPrice" },
                  total: { $sum: 1 },
                  paid: { $sum: "$isPaid" },
                  adminAssigned: { $sum: "$isAdminAssigned" },
                },
              },
              { $sort: { total: -1 } },
            ],
          },
        },
      ]);
    }

    const [
      listings,
      total,
      totalPending,
      totalApproved,
      totalRejected,
      totalAll,
      analyticsAgg,
    ] = await Promise.all([
      BusinessListing.find(filter)
        .populate("category", "name")
        .populate("subCategory", "name")
        .populate("city", "name")
        .populate("plan", "name price")
        .populate(
          "createdBy",
          "name email isOnline lastLoginAt lastLogoutAt lastSeen phoneNumber mobileNumber countryCode roles",
        )
        .sort({ [sortBy]: sortOrder })
        .skip(skip)
        .limit(limit)
        .lean(),
      BusinessListing.countDocuments(filter),
      BusinessListing.countDocuments({ ...baseFilter, status: "pending" }),
      BusinessListing.countDocuments({ ...baseFilter, status: "approved" }),
      BusinessListing.countDocuments({ ...baseFilter, status: "rejected" }),
      BusinessListing.countDocuments({ isDeleted: false }), // grand total for header badge
      analyticsPromise,
    ]);

    // Attach aggregated engagement statistics (views, calls, whatsapp, leads, website visits, reviews)
    const adminListingIds = listings.map((l) => l._id);
    if (adminListingIds.length > 0) {
      const [adminStatsData, adminReviewStatsData] = await Promise.all([
        ListingStats.aggregate([
          { $match: { listingId: { $in: adminListingIds } } },
          {
            $group: {
              _id: { listingId: "$listingId", type: "$type" },
              count: { $sum: 1 },
            },
          },
        ]),
        ReviewListing.aggregate([
          {
            $match: {
              listingId: { $in: adminListingIds },
              status: "approved",
              isDeleted: false,
            },
          },
          {
            $group: {
              _id: "$listingId",
              averageRating: { $avg: "$rating" },
              reviewCount: { $sum: 1 },
            },
          },
        ]),
      ]);

      const adminStatsMap = {};
      adminStatsData.forEach((s) => {
        const lid = s._id.listingId.toString();
        if (!adminStatsMap[lid]) adminStatsMap[lid] = {};
        adminStatsMap[lid][s._id.type] = s.count;
      });
      const adminReviewMap = {};
      adminReviewStatsData.forEach((rs) => {
        adminReviewMap[rs._id.toString()] = rs;
      });

      listings.forEach((l) => {
        const lid = l._id.toString();
        const s = adminStatsMap[lid] || {};
        const rs = adminReviewMap[lid] || {};
        const resolvedViews = Math.max(Number(l.views || 0), s.view || 0);
        l.statistics = {
          totalViews: resolvedViews,
          totalCalls: s.call || 0,
          totalWhatsapp: s.whatsapp || 0,
          totalLeads: s.lead || 0,
          websiteVisits: s.website_visit || 0,
          totalReviews: rs.reviewCount || s.review || 0,
          averageRating: rs.averageRating
            ? Number(rs.averageRating.toFixed(1))
            : 0,
        };
        l.views = resolvedViews;
      });
    }

    let analytics = null;
    if (Array.isArray(analyticsAgg) && analyticsAgg[0]) {
      const raw = analyticsAgg[0];
      const planBreakdown = { paid: 0, adminAssigned: 0, expired: 0, free: 0 };
      (raw.planCounts || []).forEach((r) => {
        if (r._id && planBreakdown[r._id] !== undefined) {
          planBreakdown[r._id] = r.count;
        }
      });

      const roleBreakdown = { User: 0, Agent: 0, Editor: 0, Admin: 0 };
      (raw.roleCounts || []).forEach((r) => {
        if (r._id && roleBreakdown[r._id] !== undefined) {
          roleBreakdown[r._id] = r.count;
        }
      });

      const leadBreakdown = { hot: 0, warm: 0, cold: 0, new: 0 };
      (raw.leadCounts || []).forEach((r) => {
        if (r._id && leadBreakdown[r._id] !== undefined) {
          leadBreakdown[r._id] = r.count;
        }
      });

      const trendMap = new Map();
      for (let i = 13; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const key = d.toISOString().slice(0, 10);
        const label = d.toLocaleDateString("en-GB", {
          day: "2-digit",
          month: "short",
        });
        trendMap.set(key, { date: label, total: 0, paid: 0 });
      }
      (raw.trend14Days || []).forEach((r) => {
        if (trendMap.has(r._id)) {
          const entry = trendMap.get(r._id);
          entry.total = r.total;
          entry.paid = r.paid;
        }
      });

      analytics = {
        totalAnalyzed:
          planBreakdown.paid +
          planBreakdown.adminAssigned +
          planBreakdown.expired +
          planBreakdown.free,
        planBreakdown,
        roleBreakdown,
        leadBreakdown,
        trend14Days: Array.from(trendMap.values()),
        paidPlanBreakdown: raw.paidPlanBreakdown || [],
      };
    }

    return successData(res, 200, true, "Admin listings fetched", {
      listings,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      statusCounts: {
        pending: totalPending,
        approved: totalApproved,
        rejected: totalRejected,
      },
      totalAll,
      ...(analytics ? { analytics } : {}),
    });
  } catch (error) {
    console.warn("Admin listing error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// update lead status
export const updateLeadStatus = async (req, res) => {
  try {
    console.log("req.params", req.params);
    console.log("req.body", req.body);
    const { listingId } = req.params;
    const { leadStatus } = req.body;
    const listing = await BusinessListing.findByIdAndUpdate(
      listingId,
      { leadStatus },
      { new: true, runValidators: true }, // important
    );

    if (!listing) {
      return res.status(404).json({
        success: false,
        message: "Listing not found",
      });
    }

    res.json({
      success: true,
      data: listing,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ─── GET RECENT LISTINGS ──────────────────────────────────────────────────────
export const getRecentListings = async (req, res) => {
  try {
    const listings = await BusinessListing.find({
      isDeleted: false,
      status: "approved",
    })
      .sort({ createdAt: -1 })
      .limit(5)
      .populate("category", "name iconSvg")
      .populate(
        "plan",
        "flags name slug theme planCode price displayOrder tableFeatures",
      )
      .select(
        "businessName businessAddress slug category images plan planStatus planExpiryDate paymentStatus createdBy",
      )
      .lean();

    const isAdminOrEditor = await isRequesterAdminOrEditor(req);
    const requesterId = req.user?.id || req.user?._id;
    listings.forEach((l) => {
      const isOwner = Boolean(
        requesterId && l.createdBy && String(l.createdBy) === String(requesterId),
      );
      applyBusinessPlanGating(l, {
        bypassPublicPlanGate: isAdminOrEditor || isOwner,
      });
      if (!isAdminOrEditor && !isOwner) {
        delete l.createdBy;
      }
    });
    return successData(
      res,
      200,
      true,
      "Recent listings fetched successfully",
      listings,
    );
  } catch (error) {
    console.warn("Recent listings fetch error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};
