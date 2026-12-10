import ListingStats from "../model/listingStatsSchema.js";
import User from "../model/userSchema.js";
import { resolveListing, MODEL_MAP } from "../utils/resolveListing.js";
import { successData, errorData } from "../services/helper.js";
import mongoose from "mongoose";

/**
 * Record a listing interaction (view, call, website_visit)
 * POST /api/v1/statistics/track
 */
export const trackEvent = async (req, res) => {
  try {
    const { type, slug } = req.params;
    const { type: eventType } = req.body;
    if (
      ![
        "view",
        "call",
        "website_visit",
        "whatsapp",
        "impression",
        "click",
        "application_click",
      ].includes(eventType)
    ) {
      return errorData(res, 400, false, "Invalid event type");
    }

    const { listing, modelName } = await resolveListing(slug, type);
    const listingId = listing._id;
    const listingModel = modelName;
    const ownerId = listing.createdBy;

    // Check if same IP already triggered this event for this listing in the last 8 hours
    const eightHoursAgo = new Date(Date.now() - 8 * 60 * 60 * 1000);
    const alreadyTracked = await ListingStats.findOne({
      listingId,
      type: eventType,
      ipAddress: req.ip,
      createdAt: { $gte: eightHoursAgo },
    });

    if (alreadyTracked) {
      return successData(res, 200, true, "Event already tracked");
    }

    // Record the stat
    await ListingStats.create({
      listingId,
      listingModel,
      type: eventType,
      userId: req.user?.id || null,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    // Increment listing counters (without updating listing updatedAt timestamp)
    try {
      if (eventType === "view") {
        await listing.constructor.findByIdAndUpdate(
          listingId,
          { $inc: { views: 1 } },
          { timestamps: false }
        );
      } else if (
        listingModel === "PropertyListing" ||
        listingModel === "MarketplaceListing"
      ) {
        if (eventType === "call") {
          await listing.constructor.findByIdAndUpdate(
            listingId,
            { $inc: { calls: 1 } },
            { timestamps: false }
          );
        } else if (eventType === "whatsapp") {
          await listing.constructor.findByIdAndUpdate(
            listingId,
            { $inc: { whatsapp: 1 } },
            { timestamps: false }
          );
        } else if (eventType === "lead") {
          await listing.constructor.findByIdAndUpdate(
            listingId,
            { $inc: { leads: 1 } },
            { timestamps: false }
          );
        }
      } else if (listingModel === "Job") {
        if (eventType === "impression") {
          await listing.constructor.findByIdAndUpdate(
            listingId,
            { $inc: { impressions: 1 } },
            { timestamps: false }
          );
        } else if (eventType === "click") {
          await listing.constructor.findByIdAndUpdate(
            listingId,
            { $inc: { clicks: 1 } },
            { timestamps: false }
          );
        } else if (eventType === "application_click") {
          await listing.constructor.findByIdAndUpdate(
            listingId,
            { $inc: { applicationClicks: 1 } },
            { timestamps: false }
          );
        }
      }
    } catch (countErr) {
      console.warn("Error incrementing listing counter:", countErr);
    }

    // Increment user stats
    const updateField =
      eventType === "view"
        ? "statistics_totalViews"
        : eventType === "call" || eventType === "whatsapp"
          ? "statistics_totalCalls"
          : eventType === "website_visit"
            ? "statistics_totalWebsiteVisits"
            : null;

    if (updateField && ownerId) {
      await User.findByIdAndUpdate(
        ownerId,
        { $inc: { [updateField]: 1 } },
        { timestamps: false }
      );
    }

    return successData(res, 200, true, "Event tracked successfully");
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.warn("trackEvent error:", err);
    return errorData(res, 500, false, "Server Error", null, err.message);
  }
};

/**
 * Get user global statistics overview
 * GET /api/v1/statistics/overview
 */
export const getUserOverview = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return errorData(res, 401, false, "Unauthorized");

    const user = await User.findById(userId);
    if (!user) return errorData(res, 404, false, "User not found");

    // Count listings by type for this user
    const [businessCount, jobCount, propertyCount, marketplaceCount] = await Promise.all([
      mongoose.model("BusinessListing").countDocuments({ createdBy: userId, isDeleted: false }),
      mongoose.model("Job").countDocuments({ createdBy: userId, isDeleted: false }),
      mongoose.model("PropertyListing").countDocuments({ createdBy: userId, isDeleted: false }),
      mongoose.model("MarketplaceListing").countDocuments({ createdBy: userId, isDeleted: false }),
    ]);

    // Global Leads Analytics (Current Week vs Previous Week)
    const today = new Date();
    today.setHours(23, 59, 59, 999);

    const startOfCurrentWeek = new Date(today);
    startOfCurrentWeek.setDate(today.getDate() - 7);
    startOfCurrentWeek.setHours(0, 0, 0, 0);

    const startOfPreviousWeek = new Date(startOfCurrentWeek);
    startOfPreviousWeek.setDate(startOfCurrentWeek.getDate() - 7);

    const getGlobalDailyLeads = async (startDate, endDate) => {
      const data = await ListingStats.aggregate([
        {
          $match: {
            type: "lead",
            createdAt: { $gte: startDate, $lte: endDate }
          }
        },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            count: { $sum: 1 }
          }
        }
      ]);

      const result = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(startDate);
        d.setDate(d.getDate() + i);
        const dateStr = d.toISOString().split("T")[0];
        const dayMatch = data.find(item => item._id === dateStr);
        result.push({
          date: dateStr,
          day: d.toLocaleDateString("en-US", { weekday: "short" }),
          count: dayMatch ? dayMatch.count : 0
        });
      }
      return result;
    };

    const currentWeekLeads = await getGlobalDailyLeads(startOfCurrentWeek, today);
    const previousWeekLeads = await getGlobalDailyLeads(startOfPreviousWeek, startOfCurrentWeek);

    const stats = {
      listingCounts: {
        total: businessCount + jobCount + propertyCount + marketplaceCount,
        business: businessCount,
        jobs: jobCount,
        properties: propertyCount,
        products: marketplaceCount,
      },
      overview: {
        totalViews: user.statistics_totalViews || 0,
        totalCalls: user.statistics_totalCalls || 0,
        totalLeads: user.statistics_totalLeads || 0,
        totalReviews: user.statistics_totalReviews || 0,
        websiteVisits: user.statistics_totalWebsiteVisits || 0,
      },
      analytics: {
        leads: {
          currentWeek: currentWeekLeads,
          previousWeek: previousWeekLeads,
          currentTotal: currentWeekLeads.reduce((acc, curr) => acc + curr.count, 0),
          previousTotal: previousWeekLeads.reduce((acc, curr) => acc + curr.count, 0)
        }
      }
    };

    return successData(res, 200, true, "User overview fetched successfully", stats);
  } catch (err) {
    console.warn("getUserOverview error:", err);
    return errorData(res, 500, false, "Server Error", null, err.message);
  }
};

/**
 * Get statistics for a particular listing
 * GET /api/v1/statistics/listing/:type/:slug
 */
export const getListingStats = async (req, res) => {
  try {
    const { type, slug } = req.params;
    const { listing, modelName } = await resolveListing(slug, type);

    // Ownership check: only the creator can see stats
    if (listing.createdBy && listing.createdBy.toString() !== req.user.id) {
      return errorData(res, 403, false, "Unauthorized: You do not own this listing");
    }

    // Get aggregated stats for this listing
    const aggregatedStats = await ListingStats.aggregate([
      { $match: { listingId: listing._id } },
      { $group: { _id: "$type", count: { $sum: 1 } } }
    ]);

    const statsMap = {
      view: 0,
      call: 0,
      website_visit: 0,
      lead: 0,
      review: 0
    };
    aggregatedStats.forEach(s => { statsMap[s._id] = s.count; });

    // Time-series data for Leads Analytics (Current Week vs Previous Week)
    const today = new Date();
    today.setHours(23, 59, 59, 999);

    const startOfCurrentWeek = new Date(today);
    startOfCurrentWeek.setDate(today.getDate() - 7);
    startOfCurrentWeek.setHours(0, 0, 0, 0);

    const startOfPreviousWeek = new Date(startOfCurrentWeek);
    startOfPreviousWeek.setDate(startOfCurrentWeek.getDate() - 7);

    const getDailyData = async (startDate, endDate) => {
      const data = await ListingStats.aggregate([
        {
          $match: {
            listingId: listing._id,
            type: "lead",
            createdAt: { $gte: startDate, $lte: endDate }
          }
        },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            count: { $sum: 1 }
          }
        }
      ]);

      // Format into a 7-day array
      const result = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(startDate);
        d.setDate(d.getDate() + i);
        const dateStr = d.toISOString().split("T")[0];
        const dayMatch = data.find(item => item._id === dateStr);
        result.push({
          date: dateStr,
          day: d.toLocaleDateString("en-US", { weekday: "short" }),
          count: dayMatch ? dayMatch.count : 0
        });
      }
      return result;
    };

    const currentWeekData = await getDailyData(startOfCurrentWeek, today);
    const previousWeekWeekStart = new Date(startOfPreviousWeek);
    const previousWeekData = await getDailyData(previousWeekWeekStart, startOfCurrentWeek);

    // Unify address field for different model structures
    const listingAddress = listing.businessAddress || listing.location?.address || listing.address || listing?.company?.address || "";

    return successData(res, 200, true, "Listing statistics fetched successfully", {
      listingId: listing._id,
      title: listing.businessName || listing.title,
      businessAddress: listingAddress,
      slug: listing.slug,
      stepCompleted: listing.stepCompleted || 0,
      overview: {
        totalViews: statsMap.view,
        totalCalls: statsMap.call,
        totalLeads: statsMap.lead,
        totalReviews: statsMap.review,
        websiteVisits: statsMap.website_visit,
      },
      analytics: {
        leads: {
          currentWeek: currentWeekData,
          previousWeek: previousWeekData,
          currentTotal: currentWeekData.reduce((acc, curr) => acc + curr.count, 0),
          previousTotal: previousWeekData.reduce((acc, curr) => acc + curr.count, 0)
        }
      }
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ status: false, message: err.message });
    console.warn("getListingStats error:", err);
    return errorData(res, 500, false, "Server Error", null, err.message);
  }
};

/**
 * Admin module-wise paginated listing tracking
 * GET /api/v1/statistics/admin-tracking?module=business&page=1&limit=20&search=
 */
export const getAdminModuleTracking = async (req, res) => {
  try {
    const userRoles = Array.isArray(req.user?.roles)
      ? req.user.roles.map(Number)
      : req.user?.role
        ? [Number(req.user.role)]
        : [];
    if (!userRoles.some((r) => [1, 2].includes(r))) {
      return errorData(res, 403, false, "Admin or Editor access required");
    }

    const modKey = String(req.query.module || "business").toLowerCase();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;
    const search = String(req.query.search || "").trim();
    const sortBy = String(req.query.sortBy || "views").trim();

    const MODULE_CFG = {
      business: {
        modelName: "BusinessListing",
        titleField: "businessName",
        select: "businessName slug status views createdBy createdAt",
      },
      job: {
        modelName: "Job",
        titleField: "title",
        select: "title slug status views impressions clicks applicationClicks createdBy createdAt",
      },
      property: {
        modelName: "PropertyListing",
        titleField: "title",
        select: "title slug status views calls whatsapp leads createdBy createdAt",
      },
      marketplace: {
        modelName: "MarketplaceListing",
        titleField: "title",
        select: "title slug status views calls whatsapp leads createdBy createdAt",
      },
    };

    const cfg = MODULE_CFG[modKey] || MODULE_CFG.business;
    const Model = mongoose.model(cfg.modelName);

    const filter = { isDeleted: false, status: "approved" };
    if (search) {
      const regex = new RegExp(search, "i");
      filter.$or = [{ [cfg.titleField]: regex }, { slug: regex }];
    }
    const categoryId = String(req.query.categoryId || "").trim();
    if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
      filter.category = new mongoose.Types.ObjectId(categoryId);
    }
    const cityId = String(req.query.cityId || "").trim();
    if (cityId && mongoose.Types.ObjectId.isValid(cityId)) {
      if (modKey === "job") {
        filter["location.city._id"] = new mongoose.Types.ObjectId(cityId);
      } else {
        filter.city = new mongoose.Types.ObjectId(cityId);
      }
    }

    const isDirectDbSort = sortBy === "views" || sortBy === "recent";
    const dbSort =
      sortBy === "recent" ? { createdAt: -1 } : { views: -1, createdAt: -1 };

    const [
      rowsOrAll,
      total,
      approvedBusinessIds,
      approvedJobIds,
      approvedPropertyDocs,
      approvedMarketplaceDocs,
    ] = await Promise.all([
      isDirectDbSort
        ? Model.find(filter)
            .select(cfg.select)
            .populate("createdBy", "name email phone country_code")
            .sort(dbSort)
            .skip(skip)
            .limit(limit)
            .lean()
        : Model.find(filter)
            .select(cfg.select)
            .populate("createdBy", "name email phone country_code")
            .lean(),
      Model.countDocuments(filter),
      mongoose.model("BusinessListing").distinct("_id", { isDeleted: false, status: "approved" }),
      mongoose.model("Job").distinct("_id", { isDeleted: false, status: "approved" }),
      mongoose.model("PropertyListing").find({ isDeleted: false, status: "approved" }).select("_id views calls whatsapp leads").lean(),
      mongoose.model("MarketplaceListing").find({ isDeleted: false, status: "approved" }).select("_id views calls whatsapp leads").lean(),
    ]);

    const approvedPropertyIds = approvedPropertyDocs.map((d) => d._id);
    const approvedMarketplaceIds = approvedMarketplaceDocs.map((d) => d._id);
    const businessCount = approvedBusinessIds.length;
    const jobCount = approvedJobIds.length;
    const propertyCount = approvedPropertyIds.length;
    const marketplaceCount = approvedMarketplaceIds.length;
    const allApprovedIds = [
      ...approvedBusinessIds,
      ...approvedJobIds,
      ...approvedPropertyIds,
      ...approvedMarketplaceIds,
    ];

    const modelEventTotals =
      allApprovedIds.length > 0
        ? await ListingStats.aggregate([
            { $match: { listingId: { $in: allApprovedIds } } },
            { $group: { _id: { model: "$listingModel", type: "$type" }, count: { $sum: 1 } } },
          ])
        : [];

    const listingIds = rowsOrAll.map((r) => r._id);
    const perListingAgg =
      listingIds.length > 0
        ? await ListingStats.aggregate([
            {
              $match: {
                listingId: { $in: listingIds },
                listingModel: cfg.modelName,
              },
            },
            {
              $group: {
                _id: { listingId: "$listingId", type: "$type" },
                count: { $sum: 1 },
              },
            },
          ])
        : [];

    const statsByListing = new Map();
    for (const entry of perListingAgg) {
      const key = String(entry._id.listingId);
      if (!statsByListing.has(key)) statsByListing.set(key, {});
      statsByListing.get(key)[entry._id.type] = entry.count;
    }

    let items = rowsOrAll.map((row) => {
      const s = statsByListing.get(String(row._id)) || {};
      return {
        _id: row._id,
        title: row.businessName || row.title || "Untitled",
        slug: row.slug,
        status: row.status,
        createdAt: row.createdAt,
        user: row.createdBy || null,
        stats: {
          views: Math.max(Number(row.views || 0), Number(s.view || 0)),
          calls: Math.max(Number(row.calls || 0), Number(s.call || 0)),
          whatsapp: Math.max(Number(row.whatsapp || 0), Number(s.whatsapp || 0)),
          websiteVisits: Number(s.website_visit || 0),
          leads: Math.max(Number(row.leads || 0), Number(s.lead || 0)),
          reviews: Number(s.review || 0),
          impressions: Math.max(Number(row.impressions || 0), Number(s.impression || 0)),
          clicks: Math.max(Number(row.clicks || 0), Number(s.click || 0)),
          applicationClicks: Math.max(
            Number(row.applicationClicks || 0),
            Number(s.application_click || 0)
          ),
        },
      };
    });

    if (!isDirectDbSort) {
      const metricKey = sortBy;
      items.sort((a, b) => {
        const diff = Number(b.stats?.[metricKey] || 0) - Number(a.stats?.[metricKey] || 0);
        if (diff !== 0) return diff;
        return Number(b.stats?.views || 0) - Number(a.stats?.views || 0);
      });
      items = items.slice(skip, skip + limit);
    }

    const summary = {
      business: { listings: businessCount, view: 0, call: 0, whatsapp: 0, website_visit: 0, lead: 0 },
      job: { listings: jobCount, view: 0, impression: 0, click: 0, application_click: 0 },
      property: { listings: propertyCount, view: 0, call: 0, whatsapp: 0, lead: 0 },
      marketplace: { listings: marketplaceCount, view: 0, call: 0, whatsapp: 0, lead: 0 },
    };

    const modelToKey = {
      BusinessListing: "business",
      Job: "job",
      PropertyListing: "property",
      MarketplaceListing: "marketplace",
    };
    for (const row of modelEventTotals) {
      const k = modelToKey[row._id?.model];
      const t = row._id?.type;
      if (k && t && summary[k]) {
        summary[k][t] = row.count;
      }
    }

    const sumDocField = (docs, field) =>
      docs.reduce((acc, d) => acc + Number(d[field] || 0), 0);

    summary.property.view = Math.max(summary.property.view, sumDocField(approvedPropertyDocs, "views"));
    summary.property.call = Math.max(summary.property.call, sumDocField(approvedPropertyDocs, "calls"));
    summary.property.whatsapp = Math.max(summary.property.whatsapp, sumDocField(approvedPropertyDocs, "whatsapp"));
    summary.property.lead = Math.max(summary.property.lead, sumDocField(approvedPropertyDocs, "leads"));

    summary.marketplace.view = Math.max(summary.marketplace.view, sumDocField(approvedMarketplaceDocs, "views"));
    summary.marketplace.call = Math.max(summary.marketplace.call, sumDocField(approvedMarketplaceDocs, "calls"));
    summary.marketplace.whatsapp = Math.max(summary.marketplace.whatsapp, sumDocField(approvedMarketplaceDocs, "whatsapp"));
    summary.marketplace.lead = Math.max(summary.marketplace.lead, sumDocField(approvedMarketplaceDocs, "leads"));

    return successData(res, 200, true, "Admin tracking fetched successfully", {
      module: modKey,
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      summary,
    });
  } catch (err) {
    console.warn("getAdminModuleTracking error:", err);
    return errorData(res, 500, false, "Server Error", null, err.message);
  }
};

/**
 * Admin category + city approved listing counts
 * GET /api/v1/statistics/category-counts?type=business|job|property|marketplace
 */
export const getCategoryListingCounts = async (req, res) => {
  try {
    const userRoles = Array.isArray(req.user?.roles)
      ? req.user.roles.map(Number)
      : req.user?.role
        ? [Number(req.user.role)]
        : [];
    if (!userRoles.some((r) => [1, 2].includes(r))) {
      return errorData(res, 403, false, "Admin or Editor access required");
    }

    const modKey = String(req.query.type || "business").toLowerCase();
    const MODEL_BY_TYPE = {
      business: "BusinessListing",
      job: "Job",
      property: "PropertyListing",
      marketplace: "MarketplaceListing",
    };
    const modelName = MODEL_BY_TYPE[modKey] || "BusinessListing";
    const Model = mongoose.model(modelName);
    const cityField = modKey === "job" ? "$location.city._id" : "$city";

    const agg = await Model.aggregate([
      { $match: { isDeleted: false, status: "approved" } },
      {
        $group: {
          _id: { category: "$category", city: cityField },
          count: { $sum: 1 },
        },
      },
    ]);

    const totalByCategory = {};
    const byCategoryAndCity = {};

    for (const row of agg) {
      const catId = row._id?.category ? String(row._id.category) : null;
      const cityId = row._id?.city ? String(row._id.city) : null;
      if (!catId) continue;

      totalByCategory[catId] = (totalByCategory[catId] || 0) + row.count;
      if (cityId) {
        if (!byCategoryAndCity[catId]) byCategoryAndCity[catId] = {};
        byCategoryAndCity[catId][cityId] =
          (byCategoryAndCity[catId][cityId] || 0) + row.count;
      }
    }

    return successData(res, 200, true, "Category listing counts fetched", {
      type: modKey,
      totalByCategory,
      byCategoryAndCity,
    });
  } catch (err) {
    console.warn("getCategoryListingCounts error:", err);
    return errorData(res, 500, false, "Server Error", null, err.message);
  }
};
