import FlashDeal from "../flash-deal/flashDealSchema.js";
import { successData, errorData } from "../../services/helper.js";

export const createFlashDeal = async (req, res) => {
  try {
    const {
      name,
      badgeText,
      description,
      basePlan,
      planType,
      dealPrice,
      durationMinutes,
      dealMode,
      startDate,
      endDate,
      eligibility,
      isActive,
      currency,
    } = req.body;

    if (!name) return errorData(res, 400, false, "Deal name is required");
    if (!basePlan) return errorData(res, 400, false, "basePlan is required");
    if (dealPrice === undefined || dealPrice === null)
      return errorData(res, 400, false, "dealPrice is required");

    const mode = dealMode === "scheduled" ? "scheduled" : "countdown";
    let parsedStart = null;
    let parsedEnd = null;
    if (mode === "scheduled") {
      if (!startDate || !endDate) {
        return errorData(res, 400, false, "Start date and end date are required for scheduled deals");
      }
      parsedStart = new Date(startDate);
      parsedEnd = new Date(endDate);
      if (Number.isNaN(parsedStart.getTime()) || Number.isNaN(parsedEnd.getTime())) {
        return errorData(res, 400, false, "Invalid start or end date");
      }
      if (parsedEnd <= parsedStart) {
        return errorData(res, 400, false, "End date must be after start date");
      }
    }

    const deal = await FlashDeal.create({
      name,
      badgeText: badgeText || (mode === "scheduled" ? name : "NOW OR NEVER"),
      description: description || "",
      basePlan,
      planType: planType || "business",
      dealPrice,
      durationMinutes: durationMinutes || 5,
      dealMode: mode,
      startDate: parsedStart,
      endDate: parsedEnd,
      eligibility: eligibility || (mode === "scheduled" ? "all_users" : "first_listing_only"),
      isActive: isActive ?? true,
      currency: currency || "AED",
    });

    return successData(res, 201, true, "Flash deal created", { deal });
  } catch (error) {
    console.warn("createFlashDeal error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

export const listFlashDeals = async (req, res) => {
  try {
    const { planType } = req.query;
    const filter = {};
    if (planType) filter.planType = planType;

    const deals = await FlashDeal.find(filter)
      .populate("basePlan", "name price theme flags")
      .sort({ createdAt: -1 })
      .lean();

    return successData(res, 200, true, "OK", { deals });
  } catch (error) {
    console.warn("listFlashDeals error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

export const updateFlashDeal = async (req, res) => {
  try {
    const { id } = req.params;
    const allowed = [
      "name",
      "badgeText",
      "description",
      "basePlan",
      "planType",
      "dealPrice",
      "durationMinutes",
      "dealMode",
      "startDate",
      "endDate",
      "eligibility",
      "isActive",
      "currency",
    ];
    const update = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        if (key === "name" || key === "badgeText" || key === "description") {
          update[key] = String(req.body[key]).trim();
        } else if (key === "dealPrice" || key === "durationMinutes") {
          update[key] = Number(req.body[key]);
        } else if (key === "startDate" || key === "endDate") {
          update[key] = req.body[key] ? new Date(req.body[key]) : null;
        } else {
          update[key] = req.body[key];
        }
      }
    }

    if (update.dealMode === "scheduled" && update.startDate && update.endDate) {
      if (update.endDate <= update.startDate) {
        return errorData(res, 400, false, "End date must be after start date");
      }
    }

    const deal = await FlashDeal.findByIdAndUpdate(id, update, {
      new: true,
      runValidators: true,
    }).populate("basePlan", "name price theme flags");
    if (!deal) return errorData(res, 404, false, "Deal not found");

    return successData(res, 200, true, "Deal updated", { deal });
  } catch (error) {
    console.warn("updateFlashDeal error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};

export const deleteFlashDeal = async (req, res) => {
  try {
    const { id } = req.params;
    const deal = await FlashDeal.findByIdAndUpdate(
      id,
      { isActive: false },
      { new: true },
    );
    if (!deal) return errorData(res, 404, false, "Deal not found");
    return successData(res, 200, true, "Deal deactivated", { deal });
  } catch (error) {
    console.warn("deleteFlashDeal error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};
