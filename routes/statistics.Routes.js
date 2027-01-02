import express from "express";
import { trackEvent, getUserOverview, getListingStats, getAdminModuleTracking, getCategoryListingCounts, getPublicLiveCounts } from "../controller/statistics.Controller.js";
import { authenticate } from "../middleware/userAuth.js";


const router = express.Router();

// Public cached live counts for homepage hero & footer
router.get("/public/live-counts", getPublicLiveCounts);

// Public / Authenticated tracking endpoint
// We use an optional check so even guest views can be tracked if we want,
// but the controller handles req.user?.id
router.post("/:type/:slug/track", trackEvent);

// Protected routes for dashboard & admin
router.get("/overview", authenticate, getUserOverview);
router.get("/listing/:type/:slug", authenticate, getListingStats);
router.get("/admin-tracking", authenticate, getAdminModuleTracking);
router.get("/category-counts", authenticate, getCategoryListingCounts);

export default router;
