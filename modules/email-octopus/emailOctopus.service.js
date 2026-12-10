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
  return User.countDocuments({
    isDeleted: { $ne: true },
    deletedAt: null,
    email: { $exists: true, $ne: "" },
    roles: {
      $in: [ROLES.USER],
      $nin: [ROLES.ADMIN, ROLES.EDITOR, ROLES.AGENT, ROLES.BDE],
    },
  });
}

/**
 * Fetches lists using EmailOctopus API v2 (Bearer token) first,
 * falling back to legacy v1.6 (?api_key=...) if v2 rejects the key.
 */
export async function fetchEmailOctopusLists(apiKey) {
  const key = String(apiKey || "").trim();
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
    // Fallback to legacy v1.6 only if key doesn't look like a v2 eo_ key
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
        throw new Error(extractEoError(v1Err));
      }
    }
    throw new Error(extractEoError(v2Err));
  }
}

export async function subscribeContactToEmailOctopus({
  apiKey,
  listId,
  email,
  name = "",
}) {
  const cleanKey = String(apiKey || "").trim();
  const cleanListId = String(listId || "").trim();
  const cleanEmail = String(email || "").trim().toLowerCase();

  if (!cleanKey || !cleanListId || !cleanEmail) {
    return { ok: false, skipped: true, reason: "Missing apiKey, listId, or email" };
  }

  const { FirstName, LastName } = splitName(name);
  const fields = {};
  if (FirstName) fields.FirstName = FirstName;
  if (LastName) fields.LastName = LastName;

  // Use API v2 (Bearer) for eo_ keys or as primary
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

    // Legacy v1.6 fallback if not a v2 eo_ key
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

    if (!result.ok && !result.skipped) {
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
 * Backfill / batch-sync all existing users with strictly the `user` role (5).
 * Validates the API key & list first so invalid credentials fail immediately.
 */
export async function syncAllExistingUsersToEmailOctopus() {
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

  const users = await User.find({
    isDeleted: { $ne: true },
    deletedAt: null,
    email: { $exists: true, $ne: "" },
    roles: {
      $in: [ROLES.USER],
      $nin: [ROLES.ADMIN, ROLES.EDITOR, ROLES.AGENT, ROLES.BDE],
    },
  })
    .select("email name roles")
    .lean();

  const eligible = users.filter(isPureUserRole);
  let synced = 0;
  let alreadySubscribed = 0;
  let failed = 0;
  const errors = [];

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
        }).then((r) => ({ email: u.email, ...r }))
      )
    );

    for (const r of results) {
      if (r.ok && r.alreadySubscribed) {
        alreadySubscribed += 1;
      } else if (r.ok) {
        synced += 1;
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

  const summary = {
    total: eligible.length,
    synced,
    alreadySubscribed,
    failed,
    message: `Processed ${eligible.length} user(s): ${synced} newly synced, ${alreadySubscribed} already subscribed, ${failed} failed.`,
  };

  config.lastSyncAt = new Date();
  config.lastSyncSummary = summary;
  await config.save();

  return { summary, errors };
}
