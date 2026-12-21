// ─── routes/businessListing.routes.js ────────────────────────────────────────
import express from "express";
import {
  createListing,
  updateListingStep,
  getAllListingsWithPaginationAndFilters,
  getListingBySlug,
  deleteListing,
  getFeaturesAndAdditionalFieldsByCategory,
  getListingByUser,
  updateListingStatus,
  getListingsByCategoryAndCity,
  getApprovedListings,
  getFeaturesAndAdditionalFieldsByCategorySlug,
  sendBusinessDigestMail,
  unpublishListing,
  upsertAdditionalFields,
  publishListing,
  getAdminCompletedListings,
  updateLeadStatus,
  getRecentListings,
} from "../controller/businessListing.Controller.js";
import { setUploadFolder } from "../middleware/setUploadFolder.js";
import upload from "../middleware/multerConfig.js";
import { validateBusinessStep } from "../middleware/validateBusiness.js";
import {
  authenticate,
  optionalAuth,
  authorizeAdmin,
} from "../middleware/userAuth.js";

const router = express.Router();

// Create — always step 1
router.post(
  "/create-listing/step/:step",
  // optionalAuth,
  authenticate,
  setUploadFolder("business-listings"),
  upload.fields([
    { name: "logo", maxCount: 1 },
    { name: "images", maxCount: 10 },
  ]),
  validateBusinessStep,
  createListing,
);

// Update — uses slug, not id
router.put(
  "/update-listing/:slug/step/:step",
  authenticate,
  // optionalAuth,
  setUploadFolder("business-listings"),
  upload.fields([
    { name: "logo", maxCount: 1 },
    { name: "images", maxCount: 10 },
  ]),
  validateBusinessStep,
  updateListingStep,
);

router.get("/", (req, res) => {
  res.send(`
    <h1 style="text-align:center;">
      Welcome to AddressGuru UAE Backend Business Listing Router
    </h1>
  `);
});

router.get("/get-listing-by-user/", authenticate, getListingByUser);
router.get(
  "/get-listing-by-category-and-city/:category_slug/:city_slug",
  optionalAuth,
  getListingsByCategoryAndCity,
);
router.get(
  "/get-all-listings",
  optionalAuth,
  getAllListingsWithPaginationAndFilters,
);
router.get("/get-listing-by-slug/:slug", optionalAuth, getListingBySlug);
router.get("/get-listing-by-id/:slug", optionalAuth, getListingBySlug);
router.get("/get-listing/:slug", optionalAuth, getListingBySlug);
router.get("/get-recent-listings", optionalAuth, getRecentListings);
router.delete("/delete-listing/:slug", authenticate, deleteListing);

router.put(
  "/:listingId/additional-fields",
  authenticate,
  upsertAdditionalFields,
);

router.get("/get-approved-listings", optionalAuth, getApprovedListings);

// in your listing routes file
router.put("/:id/status", authenticate, updateListingStatus);
router.patch("/:identifier/unpublish", authenticate, unpublishListing);
router.patch("/:identifier/publish", authenticate, publishListing);

// Features + additional fields by category (used to build step 1 form)
router.get(
  "/get-features/:category_id",
  getFeaturesAndAdditionalFieldsByCategory,
);

// features by slug
router.get(
  "/features/:category_slug",
  getFeaturesAndAdditionalFieldsByCategorySlug,
);
router.post("/send-digest", sendBusinessDigestMail);

router.get("/admin/listings", authenticate, getAdminCompletedListings);

router.patch("/:listingId/lead-status", authenticate, updateLeadStatus);

export default router;
