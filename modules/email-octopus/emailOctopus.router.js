import express from "express";
import { authenticate } from "../../middleware/userAuth.js";
import { ROLES } from "../../services/constant.js";
import { successData, errorData } from "../../services/helper.js";
import {
  countEligibleUsers,
  countUnsyncedUsers,
  fetchEmailOctopusLists,
  getOrCreateEmailOctopusConfig,
  maskApiKey,
  syncAllExistingUsersToEmailOctopus,
} from "./emailOctopus.service.js";

const router = express.Router();

function requireAdmin(req, res, next) {
  const userRoles = Array.isArray(req.user?.roles)
    ? req.user.roles.map(Number)
    : req.user?.role
      ? [Number(req.user.role)]
      : [];
  if (!userRoles.includes(ROLES.ADMIN)) {
    return errorData(res, 403, false, "Admin access required");
  }
  next();
}

router.use(authenticate, requireAdmin);

// GET /email-octopus/config
router.get("/config", async (req, res) => {
  try {
    const [config, eligibleUsersCount, unsyncedUsersCount] = await Promise.all([
      getOrCreateEmailOctopusConfig(),
      countEligibleUsers(),
      countUnsyncedUsers(),
    ]);

    return successData(res, 200, true, "EmailOctopus config fetched", {
      hasApiKey: Boolean(config.apiKey),
      apiKey: config.apiKey || "",
      apiKeyMasked: maskApiKey(config.apiKey),
      listId: config.listId || "",
      listName: config.listName || "subscribers",
      enabled: config.enabled,
      autoSyncOnSignup: config.autoSyncOnSignup,
      lastSyncAt: config.lastSyncAt,
      lastSyncSummary: config.lastSyncSummary,
      eligibleUsersCount,
      unsyncedUsersCount,
    });
  } catch (err) {
    console.warn("GET /email-octopus/config error:", err);
    return errorData(res, 500, false, "Failed to fetch EmailOctopus config", null, err.message);
  }
});

// PUT /email-octopus/config
router.put("/config", async (req, res) => {
  try {
    const { apiKey, listId, listName, enabled, autoSyncOnSignup } = req.body || {};
    const config = await getOrCreateEmailOctopusConfig();

    if (typeof apiKey === "string") {
      const trimmed = apiKey.trim();
      if (trimmed && !trimmed.includes("••••")) {
        config.apiKey = trimmed;
      }
    }
    if (typeof listId === "string") {
      config.listId = listId.trim();
    }
    if (typeof listName === "string") {
      config.listName = listName.trim() || "subscribers";
    }
    if (typeof enabled === "boolean") {
      config.enabled = enabled;
    }
    if (typeof autoSyncOnSignup === "boolean") {
      config.autoSyncOnSignup = autoSyncOnSignup;
    }

    await config.save();

    return successData(res, 200, true, "EmailOctopus settings saved successfully", {
      hasApiKey: Boolean(config.apiKey),
      apiKey: config.apiKey || "",
      apiKeyMasked: maskApiKey(config.apiKey),
      listId: config.listId || "",
      listName: config.listName || "subscribers",
      enabled: config.enabled,
      autoSyncOnSignup: config.autoSyncOnSignup,
      lastSyncAt: config.lastSyncAt,
      lastSyncSummary: config.lastSyncSummary,
    });
  } catch (err) {
    console.warn("PUT /email-octopus/config error:", err);
    return errorData(res, 500, false, "Failed to save EmailOctopus config", null, err.message);
  }
});

// POST /email-octopus/lists — test API key & fetch lists from EmailOctopus
router.post("/lists", async (req, res) => {
  try {
    const config = await getOrCreateEmailOctopusConfig();
    const providedKey =
      typeof req.body?.apiKey === "string" &&
      req.body.apiKey.trim() &&
      !req.body.apiKey.includes("••••")
        ? req.body.apiKey.trim()
        : config.apiKey;

    if (!providedKey) {
      return errorData(res, 400, false, "Please enter an EmailOctopus API key first");
    }

    const lists = await fetchEmailOctopusLists(providedKey);
    return successData(res, 200, true, "EmailOctopus lists fetched", { lists });
  } catch (err) {
    const msg =
      err?.response?.data?.error?.message || err.message || "Failed to connect to EmailOctopus";
    return errorData(res, 400, false, msg);
  }
});

// POST /email-octopus/sync-users — backfill unsynced (or all) pure-user accounts
router.post("/sync-users", async (req, res) => {
  try {
    const forceAll = Boolean(req.body?.forceAll);
    const result = await syncAllExistingUsersToEmailOctopus({ forceAll });
    const unsyncedUsersCount = await countUnsyncedUsers();
    return successData(res, 200, true, result.summary.message, {
      ...result,
      unsyncedUsersCount,
    });
  } catch (err) {
    console.warn("POST /email-octopus/sync-users error:", err);
    return errorData(res, 400, false, err.message || "Failed to sync users");
  }
});

export default router;
