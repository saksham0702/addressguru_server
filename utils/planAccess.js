import mongoose from "mongoose";
import Plan from "../model/plansSchema.js";
import User from "../model/userSchema.js";
import BusinessListing from "../model/businessListingSchema.js";
import MarketplaceListing from "../model/marketplaceListingSchema.js";
import PropertyListing from "../model/propertiesListingSchema.js";
import JobListing from "../model/jobsListingSchema.js";

/**
 * Plan-based feature gating helper for BusinessListing responses.
 * Uses `plan.tableFeatures` (active schema), `plan.flags` (legacy fallback),
 * `planStatus`, `planExpiryDate`, and `paymentStatus`.
 */

export const isFreePlanDoc = (plan) => {
  if (!plan) return false;
  const price = Number(plan.price ?? 0);
  const slug = String(plan.slug || "").toLowerCase();
  const name = String(plan.name || "").trim().toLowerCase();
  return price <= 0 || slug.includes("free") || /^free\b/.test(name);
};

const resolveListingModelsForPlanType = (planType) => {
  const pt = String(planType || "").toLowerCase().trim();
  if (pt === "business") return [{ Model: BusinessListing, planType: "business" }];
  if (pt === "marketplace") return [{ Model: MarketplaceListing, planType: "marketplace" }];
  if (pt === "property" || pt === "properties") {
    return [{ Model: PropertyListing, planType: "property" }];
  }
  if (pt === "job" || pt === "jobs") return [{ Model: JobListing, planType: "job" }];
  return [
    { Model: BusinessListing, planType: "business" },
    { Model: MarketplaceListing, planType: "marketplace" },
    { Model: PropertyListing, planType: "property" },
    { Model: JobListing, planType: "job" },
  ];
};

/**
 * Returns true if a non-privileged user (not role 1=admin, 2=editor, 3=agent)
 * has already used a free plan listing for the given planType.
 * Pass `excludeListingId` so a user completing/editing their 1st free listing is never blocked.
 */
export const hasUserUsedFreeListing = async ({
  userId,
  planType = "business",
  excludeListingId = null,
}) => {
  if (!userId) return false;

  const user = await User.findById(userId).select("roles role").lean();
  const userRoles = Array.isArray(user?.roles)
    ? user.roles.map(Number)
    : user?.role
      ? [Number(user.role)]
      : [];
  const isFreeAccessRole = userRoles.some((r) => [1, 2, 3].includes(r));
  if (isFreeAccessRole) return false;

  const targets = resolveListingModelsForPlanType(planType);
  const excludeObjId =
    excludeListingId && mongoose.Types.ObjectId.isValid(String(excludeListingId))
      ? new mongoose.Types.ObjectId(String(excludeListingId))
      : null;

  const freePlanDocs = await Plan.find({
    isDeleted: { $ne: true },
    $or: [{ price: { $lte: 0 } }, { slug: /free/i }, { name: /^free\b/i }],
  })
    .select("_id planType")
    .lean();

  for (const target of targets) {
    const freePlanIds = freePlanDocs
      .filter((p) => {
        const pt = String(p.planType || "").toLowerCase();
        if (target.planType === "job") return pt === "job" || pt === "jobs";
        if (target.planType === "property") return pt === "property" || pt === "properties";
        return pt === target.planType;
      })
      .map((p) => p._id);

    const orClauses = [{ planStatus: "free" }];
    if (freePlanIds.length > 0) {
      orClauses.push({ plan: { $in: freePlanIds } });
    }

    const query = {
      createdBy: userId,
      isDeleted: { $ne: true },
      $or: orClauses,
    };
    if (excludeObjId) {
      query._id = { $ne: excludeObjId };
    }

    const count = await target.Model.countDocuments(query);
    if (count >= 1) return true;
  }

  return false;
};

const normalizeFeatureToken = (value) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

const getTableFeatureValue = (plan, key, labelAliases = []) => {
  if (!Array.isArray(plan?.tableFeatures) || plan.tableFeatures.length === 0) {
    return undefined;
  }

  const targetKey = normalizeFeatureToken(key);
  const aliasSet = new Set(labelAliases.map(normalizeFeatureToken).filter(Boolean));

  const exact = plan.tableFeatures.find((item) => item?.key === key);
  if (exact && exact.value !== undefined) return exact.value;

  const matched = plan.tableFeatures.find((item) => {
    const k = normalizeFeatureToken(item?.key);
    const l = normalizeFeatureToken(item?.label);
    return (targetKey && k === targetKey) || (l && aliasSet.has(l));
  });

  return matched?.value;
};

const toFeatureBoolean = (val) => {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val > 0;
  const s = String(val ?? "").trim().toLowerCase();
  if (!s || s === "false" || s === "0" || s === "no" || s === "none") return false;
  return true;
};

export const resolveBusinessPlanAccess = (listing) => {
  const plan = listing?.plan && typeof listing.plan === "object" ? listing.plan : {};
  const planFlags = plan.flags || {};

  const isExpired =
    listing?.planStatus === "expired" ||
    Boolean(listing?.planExpiryDate && new Date(listing.planExpiryDate) < new Date());

  const isPaidStatus =
    listing?.planStatus === "admin_assigned" ||
    listing?.planStatus === "role_free" ||
    listing?.paymentStatus === "paid" ||
    (listing?.planStatus === "active" && !isExpired);

  const isFreePlanSlug =
    plan.slug === "free-plan" ||
    plan.slug === "free" ||
    (typeof plan.name === "string" && /^free\b/i.test(plan.name.trim()));

  const isFreeTier =
    isExpired ||
    isFreePlanSlug ||
    (typeof plan.price === "number" && plan.price === 0 && !isPaidStatus) ||
    (!listing?.plan && (listing?.planStatus === "free" || !listing?.planStatus));

  const verifiedBadgeVal = getTableFeatureValue(plan, "verifiedBadge", [
    "Verified Badge",
    "AG Trusted Badge",
  ]);
  const isTopPlan =
    !isExpired &&
    Boolean(
      planFlags.highlightBadge ||
        plan.theme === "gold" ||
        plan.slug === "premium-plan" ||
        plan.slug === "featured" ||
        plan.planCode === "F_PLAN" ||
        verifiedBadgeVal === "Premium Verified" ||
        (typeof plan.name === "string" && /premium|featured/i.test(plan.name)),
    );

  const tfWebsite = getTableFeatureValue(plan, "websiteLinkDisplay", [
    "Website Link Display",
    "Website Link",
  ]);
  const websiteLinkAllowed =
    !isExpired &&
    (tfWebsite !== undefined
      ? toFeatureBoolean(tfWebsite)
      : planFlags.websiteLinkAllowed !== undefined
        ? Boolean(planFlags.websiteLinkAllowed)
        : !isFreeTier);

  const tfSocial = getTableFeatureValue(plan, "socialMediaLinks", [
    "Social Media Links",
    "Social Media Link",
    "Social Links",
  ]);
  const socialLinksAllowed =
    !isExpired &&
    (tfSocial !== undefined
      ? toFeatureBoolean(tfSocial)
      : planFlags.socialMediaLinks !== undefined
        ? Boolean(planFlags.socialMediaLinks)
        : !isFreeTier);

  const tfSimilar = getTableFeatureValue(plan, "similarBusinessRecommendation", [
    "Similar Business Recommendation",
  ]);
  const similarBusinessAllowed =
    !isExpired &&
    (tfSimilar !== undefined ? toFeatureBoolean(tfSimilar) : !isFreeTier);

  const tfLead = getTableFeatureValue(plan, "leadEnquiryForm", [
    "Lead Enquiry Form",
  ]);
  const canEnquire =
    tfLead !== undefined
      ? toFeatureBoolean(tfLead)
      : planFlags.leadEnquiryForm !== undefined
        ? Boolean(planFlags.leadEnquiryForm)
        : true;

  return {
    isExpired,
    isFreeTier,
    isTopPlan,
    websiteLinkAllowed,
    socialLinksAllowed,
    similarBusinessAllowed,
    canEnquire,
  };
};

export const applyBusinessPlanGating = (
  listing,
  { bypassPublicPlanGate = false } = {},
) => {
  if (!listing) return listing;

  const access = resolveBusinessPlanAccess(listing);

  if (!bypassPublicPlanGate) {
    if (!access.websiteLinkAllowed) {
      listing.websiteLink = null;
    }
    if (!access.socialLinksAllowed && listing.socialLinks) {
      listing.socialLinks = null;
    }
    listing.canEnquire = access.canEnquire;
  } else {
    listing.canEnquire = true;
  }

  listing.planAccess = {
    websiteLinkAllowed: bypassPublicPlanGate ? true : access.websiteLinkAllowed,
    socialLinksAllowed: bypassPublicPlanGate ? true : access.socialLinksAllowed,
    similarBusinessAllowed: bypassPublicPlanGate
      ? true
      : access.similarBusinessAllowed,
    canEnquire: bypassPublicPlanGate ? true : access.canEnquire,
    isFreeTier: access.isFreeTier,
    isTopPlan: access.isTopPlan,
  };
  listing.isTrusted = !access.isFreeTier || access.isTopPlan;
  delete listing.plan;

  return listing;
};
