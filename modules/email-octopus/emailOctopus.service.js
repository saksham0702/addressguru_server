import axios from "axios";
import EmailOctopusConfig from "../../model/emailOctopusConfigSchema.js";
import User from "../../model/userSchema.js";
import { ROLES } from "../../services/constant.js";

const EMAIL_OCTOPUS_V2_URL = "https://api.emailoctopus.com";
const EMAIL_OCTOPUS_V1_URL = "https://emailoctopus.com/api/1.6";

/**
 * Returns true ONLY if the user has the standard USER role (5)
 * and does NOT hold any elevated role (Admin, Editor, Agent, BDE).
 */
export function isPureUserRole(user) {
  if (!user || !user.email) return false;
  const roles = Array.isArray(user.roles)
    ? user.roles.map(Number)
    : user.role
      ? [Number(user.role)]
      : [];
  if (!roles.includes(ROLES.USER)) return false;
  const elevated = [ROLES.ADMIN, ROLES.EDITOR, ROLES.AGENT, ROLES.BDE];
  return !roles.some((r) => elevated.includes(r));
}

export function maskApiKey(key = "") {
  const clean = String(key || "").trim();
  if (!clean) return "";
  if (clean.length <= 8) return "••••••••";
  return `${clean.slice(0, 4)}••••••••${clean.slice(-4)}`;
}

function splitName(fullName = "") {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { FirstName: "", LastName: "" };
  if (parts.length === 1) return { FirstName: parts[0], LastName: "" };
  return {
    FirstName: parts[0],
    LastName: parts.slice(1).join(" "),
  };
}

function extractEoError(err) {
  const data = err?.response?.data;
  return (
    data?.detail ||
    data?.error?.message ||
    data?.message ||
    data?.title ||
    err?.message ||
    "EmailOctopus request failed"
  );
}

const PURE_USER_QUERY = {
  isDeleted: { $ne: true },
  deletedAt: null,
  email: { $exists: true, $ne: "" },
  roles: {
    $in: [ROLES.USER],
    $nin: [ROLES.ADMIN, ROLES.EDITOR, ROLES.AGENT, ROLES.BDE],
  },
};

export async function getOrCreateEmailOctopusConfig() {
  let config = await EmailOctopusConfig.findOne({ key: "default" });
  if (!config) {
    config = await EmailOctopusConfig.create({
      key: "default",
      listName: "subscribers",
      enabled: true,
      autoSyncOnSignup: true,
    });
  }
  return config;
}

export async function countEligibleUsers() {
  return User.countDocuments(PURE_USER_QUERY);
}

export async function countUnsyncedUsers() {
  return User.countDocuments({
    ...PURE_USER_QUERY,
    emailOctopusSyncedAt: null,
  });
}

/**
 * Fetches lists using EmailOctopus API v2 (Bearer token) first,
 * falling back to legacy v1.6 (?api_key=...) only when appropriate,
 * and preserving the v2 error message if both fail.
 */
function sanitizeApiKey(raw = "") {
  return String(raw || "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
}

export async function fetchEmailOctopusLists(apiKey) {
  const key = sanitizeApiKey(apiKey);
  if (!key) {
    throw new Error("EmailOctopus API key is required");
  }

  try {
    const res = await axios.get(`${EMAIL_OCTOPUS_V2_URL}/lists`, {
      params: { limit: 100 },
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
      },
      timeout: 15000,
    });
    const lists = Array.isArray(res.data?.data) ? res.data.data : [];
    return lists.map((l) => ({
      id: l.id,
      name: l.name,
      counts: l.counts || {},
      created_at: l.created_at,
    }));
  } catch (v2Err) {
    const v2Message = extractEoError(v2Err);
    if (!key.startsWith("eo_")) {
      try {
        const resV1 = await axios.get(`${EMAIL_OCTOPUS_V1_URL}/lists`, {
          params: { api_key: key, limit: 100 },
          timeout: 15000,
        });
        const lists = Array.isArray(resV1.data?.data) ? resV1.data.data : [];
        return lists.map((l) => ({
          id: l.id,
          name: l.name,
          counts: l.counts || {},
          created_at: l.created_at,
        }));
      } catch (v1Err) {
        const v1Message = extractEoError(v1Err);
        throw new Error(
          v2Message && v2Message !== v1Message
            ? `${v2Message} (v1.6 fallback: ${v1Message})`
            : v2Message || v1Message
        );
      }
    }
    throw new Error(v2Message);
  }
}

export async function subscribeContactToEmailOctopus({
  apiKey,
  listId,
  email,
  name = "",
}) {
  const cleanKey = sanitizeApiKey(apiKey);
  const cleanListId = String(listId || "").trim();
  const cleanEmail = String(email || "").trim().toLowerCase();

  if (!cleanKey || !cleanListId || !cleanEmail) {
    return { ok: false, skipped: true, reason: "Missing apiKey, listId, or email" };
  }

  const { FirstName, LastName } = splitName(name);
  const fields = {};
  if (FirstName) fields.FirstName = FirstName;
  if (LastName) fields.LastName = LastName;

  try {
    await axios.post(
      `${EMAIL_OCTOPUS_V2_URL}/lists/${encodeURIComponent(cleanListId)}/contacts`,
      {
        email_address: cleanEmail,
        fields,
        status: "subscribed",
      },
      {
        headers: {
          Authorization: `Bearer ${cleanKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        timeout: 15000,
      }
    );
    return { ok: true, alreadySubscribed: false };
  } catch (v2Err) {
    const status = v2Err?.response?.status;
    const errType = String(v2Err?.response?.data?.type || "");
    const code = v2Err?.response?.data?.error?.code || "";

    if (
      status === 409 ||
      errType.includes("already-exists") ||
      code === "MEMBER_EXISTS_WITH_EMAIL_ADDRESS"
    ) {
      return { ok: true, alreadySubscribed: true };
    }

    if (!cleanKey.startsWith("eo_") && (status === 401 || status === 403)) {
      try {
        await axios.post(
          `${EMAIL_OCTOPUS_V1_URL}/lists/${encodeURIComponent(cleanListId)}/contacts`,
          {
            api_key: cleanKey,
            email_address: cleanEmail,
            fields,
            status: "SUBSCRIBED",
          },
          {
            headers: { "Content-Type": "application/json" },
            timeout: 15000,
          }
        );
        return { ok: true, alreadySubscribed: false };
      } catch (v1Err) {
        const v1Code = v1Err?.response?.data?.error?.code;
        if (v1Err?.response?.status === 409 || v1Code === "MEMBER_EXISTS_WITH_EMAIL_ADDRESS") {
          return { ok: true, alreadySubscribed: true };
        }
        return { ok: false, error: extractEoError(v1Err), code: v1Code };
      }
    }

    return { ok: false, error: extractEoError(v2Err), code: code || errType };
  }
}

/**
 * Non-blocking sync called whenever a new user is registered/created.
 * Only syncs users who strictly have the `user` role (5).
 */
export async function syncUserToEmailOctopus(user) {
  try {
    if (!isPureUserRole(user)) return { skipped: true, reason: "Not pure user role" };

    const config = await getOrCreateEmailOctopusConfig();
    if (!config.enabled || !config.autoSyncOnSignup) {
      return { skipped: true, reason: "Auto-sync disabled" };
    }
    if (!config.apiKey || !config.listId) {
      return { skipped: true, reason: "EmailOctopus credentials not configured" };
    }

    const result = await subscribeContactToEmailOctopus({
      apiKey: config.apiKey,
      listId: config.listId,
      email: user.email,
      name: user.name || "",
    });

    if (result.ok && user._id) {
      await User.updateOne(
        { _id: user._id },
        { $set: { emailOctopusSyncedAt: new Date() } }
      ).catch(() => {});
    } else if (!result.ok && !result.skipped) {
      console.warn(
        `[EmailOctopus] Failed to sync ${user.email}:`,
        result.error || "Unknown error"
      );
    }
    return result;
  } catch (err) {
    console.warn("[EmailOctopus] syncUserToEmailOctopus error:", err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Backfill / batch-sync existing users with strictly the `user` role (5).
 * By default only processes unsynced users (`emailOctopusSyncedAt: null`) so it is fast.
 */
export async function syncAllExistingUsersToEmailOctopus({
  forceAll = false,
  limit = 0,
} = {}) {
  const config = await getOrCreateEmailOctopusConfig();
  if (!config.apiKey || !config.listId) {
    throw new Error("Please save your EmailOctopus API Key and List ID first.");
  }

  // Pre-flight check: verify API key & list exist before looping through users
  const lists = await fetchEmailOctopusLists(config.apiKey);
  const matchedList = lists.find((l) => String(l.id) === String(config.listId).trim());
  if (!matchedList) {
    throw new Error(
      `List ID "${config.listId}" was not found in your EmailOctopus account. Click "Fetch Lists" and select a valid list.`
    );
  }

  const query = forceAll
    ? PURE_USER_QUERY
    : { ...PURE_USER_QUERY, emailOctopusSyncedAt: null };

  let cursor = User.find(query).select("_id email name roles").sort({ createdAt: -1 });
  if (limit > 0) cursor = cursor.limit(limit);
  const users = await cursor.lean();

  const eligible = users.filter(isPureUserRole);
  let synced = 0;
  let alreadySubscribed = 0;
  let failed = 0;
  const errors = [];
  const syncedIds = [];

  const BATCH_SIZE = 5;
  for (let i = 0; i < eligible.length; i += BATCH_SIZE) {
    const batch = eligible.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map((u) =>
        subscribeContactToEmailOctopus({
          apiKey: config.apiKey,
          listId: config.listId,
          email: u.email,
          name: u.name || "",
        }).then((r) => ({ _id: u._id, email: u.email, ...r }))
      )
    );

    for (const r of results) {
      if (r.ok && r.alreadySubscribed) {
        alreadySubscribed += 1;
        syncedIds.push(r._id);
      } else if (r.ok) {
        synced += 1;
        syncedIds.push(r._id);
      } else {
        failed += 1;
        if (errors.length < 10) {
          errors.push({ email: r.email, error: r.error || "Failed" });
        }
      }
    }

    if (i + BATCH_SIZE < eligible.length) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  if (syncedIds.length > 0) {
    await User.updateMany(
      { _id: { $in: syncedIds } },
      { $set: { emailOctopusSyncedAt: new Date() } }
    );
  }

  const summary = {
    total: eligible.length,
    synced,
    alreadySubscribed,
    failed,
    message:
      eligible.length === 0
        ? "All eligible User-role accounts are already synced."
        : `Processed ${eligible.length} user(s): ${synced} newly synced, ${alreadySubscribed} already subscribed, ${failed} failed.`,
  };

  config.lastSyncAt = new Date();
  config.lastSyncSummary = summary;
  await config.save();

  return { summary, errors };
}

let autoSyncTimer = null;
let autoSyncRunning = false;

/**
 * Self-healing background auto-sync every 15 minutes for any unsynced `user`-role accounts.
 */
export function startEmailOctopusAutoSyncCron() {
  if (autoSyncTimer) return;
  const INTERVAL_MS = 15 * 60 * 1000;

  const tick = async () => {
    if (autoSyncRunning) return;
    autoSyncRunning = true;
    try {
      const config = await getOrCreateEmailOctopusConfig();
      if (!config.enabled || !config.autoSyncOnSignup || !config.apiKey || !config.listId) {
        return;
      }
      const pendingCount = await countUnsyncedUsers();
      if (pendingCount === 0) return;

      const { summary } = await syncAllExistingUsersToEmailOctopus({
        forceAll: false,
        limit: 50,
      });
      console.log("[EmailOctopus AutoSync]", summary.message);
    } catch (err) {
      console.warn("[EmailOctopus AutoSync] Skipped/failed:", err.message);
    } finally {
      autoSyncRunning = false;
    }
  };

  // Run once 30s after boot, then every 15 minutes
  setTimeout(tick, 30 * 1000).unref?.();
  autoSyncTimer = setInterval(tick, INTERVAL_MS);
  autoSyncTimer.unref?.();
}
