/**
 * Plan-based feature gating helper for BusinessListing responses.
 * Uses `plan.tableFeatures` (active schema), `plan.flags` (legacy fallback),
 * `planStatus`, `planExpiryDate`, and `paymentStatus`.
 */

const getTableFeatureValue = (plan, key) => {
  if (!Array.isArray(plan?.tableFeatures)) return undefined;
  const entry = plan.tableFeatures.find((item) => item?.key === key);
  return entry?.value;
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

  const verifiedBadgeVal = getTableFeatureValue(plan, "verifiedBadge");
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

  const tfWebsite = getTableFeatureValue(plan, "websiteLinkDisplay");
  const websiteLinkAllowed =
    !isExpired &&
    (tfWebsite !== undefined
      ? Boolean(tfWebsite)
      : planFlags.websiteLinkAllowed !== undefined
        ? Boolean(planFlags.websiteLinkAllowed)
        : !isFreeTier);

  const tfSocial = getTableFeatureValue(plan, "socialMediaLinks");
  const socialLinksAllowed =
    !isExpired &&
    (tfSocial !== undefined
      ? Boolean(tfSocial)
      : planFlags.socialMediaLinks !== undefined
        ? Boolean(planFlags.socialMediaLinks)
        : !isFreeTier);

  const tfLead = getTableFeatureValue(plan, "leadEnquiryForm");
  const canEnquire =
    tfLead !== undefined
      ? Boolean(tfLead)
      : planFlags.leadEnquiryForm !== undefined
        ? Boolean(planFlags.leadEnquiryForm)
        : true;

  return {
    isExpired,
    isFreeTier,
    isTopPlan,
    websiteLinkAllowed,
    socialLinksAllowed,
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

  listing.isTrusted = !access.isFreeTier || access.isTopPlan;
  delete listing.plan;

  return listing;
};
