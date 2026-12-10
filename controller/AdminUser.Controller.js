/**
 * adminUserCrudController.js
 *
 * Full CRUD for admin-managed users.
 * Routes (all under /api/admin/users):
 *
 *   POST   /create           → create user
 *   GET    /                 → list all users (pagination + filters)
 *   GET    /:id              → get single user
 *   PATCH  /:id              → update user (name, email, phone, roles, city, status, password)
 *   DELETE /:id              → soft delete  (isDeleted=true)
 *   PATCH  /:id/restore      → restore soft-deleted user
 */

import bcrypt from "bcrypt";
import User from "../model/userSchema.js";
import { ROLE_NAMES, ROLES, VALID_ROLES } from "../services/constant.js";
import { errorData, successData } from "../services/helper.js";
import { syncUserToEmailOctopus } from "../modules/email-octopus/emailOctopus.service.js";

const SALT_ROUNDS = 10;

// ─── Helpers ──────────────────────────────────────────────────────────────────

const isStrongPassword = (pwd) =>
  /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-={}[\]:;"'<>,.?/\\|`~]).{8,}$/.test(
    pwd,
  );

const sanitizeUser = (user) => {
  const obj = user.toObject ? user.toObject() : { ...user };
  delete obj.password;
  delete obj.otp;
  delete obj.otpCreatedAt;
  delete obj.refreshTokenEncrypted;
  obj.roleNames = (obj.roles ?? []).map((r) => ROLE_NAMES[r] ?? "Unknown");
  return obj;
};

// ─────────────────────────────────────────────────────────────────────────────
// CREATE  —  POST /api/admin/users/create
// ─────────────────────────────────────────────────────────────────────────────
export const adminCreateUser = async (req, res) => {
  try {
    const adminId = req.user?.user?.id ?? req.user?.id;
    const { name, email, password, roles, phone, country_code, city, permission, permissions } =
      req.body;

    // required
    if (!name?.trim()) return errorData(res, 400, false, "Name is required.");
    if (!email?.trim()) return errorData(res, 400, false, "Email is required.");
    if (!/^\S+@\S+\.\S+$/.test(email))
      return errorData(res, 400, false, "Invalid email format.");
    if (!password) return errorData(res, 400, false, "Password is required.");
    if (!isStrongPassword(password))
      return errorData(
        res,
        400,
        false,
        "Password must be 8+ chars with uppercase, lowercase, number and special character.",
      );

    // roles
    if (!roles || !Array.isArray(roles) || roles.length === 0)
      return errorData(
        res,
        400,
        false,
        "Roles array is required. e.g. [2] or [3,4]",
      );

    const parsedRoles = [...new Set(roles.map(Number))];
    const invalidRoles = parsedRoles.filter((r) => !VALID_ROLES.includes(r));
    if (invalidRoles.length > 0)
      return errorData(
        res,
        400,
        false,
        `Invalid role(s): ${invalidRoles.join(", ")}. Valid: ${VALID_ROLES.map(
          (r) => `${r}=${ROLE_NAMES[r]}`,
        ).join(", ")}`,
      );
    const requesterRoles = req.user?.roles || (req.user?.role ? [Number(req.user.role)] : [5]);
    if (parsedRoles.includes(ROLES.ADMIN) && !requesterRoles.includes(ROLES.ADMIN))
      return errorData(res, 403, false, "Only Admin can assign Admin role.");

    // duplicates
    const emailExists = await User.findOne({
      email: email.toLowerCase().trim(),
    });
    if (emailExists)
      return errorData(res, 409, false, "Email is already registered.");
    if (phone) {
      const phoneExists = await User.findOne({ phone });
      if (phoneExists)
        return errorData(
          res,
          409,
          false,
          "Phone number is already registered.",
        );
    }

    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);

    const assignedPermissions = Array.isArray(permission || permissions)
      ? (permission || permissions)
      : (parsedRoles.includes(ROLES.ADMIN) ? ["all"] : []);

    const newUser = await User.create({
      name: name.trim(),
      email: email.toLowerCase().trim(),
      password: hashedPassword,
      roles: parsedRoles,
      permission: assignedPermissions,
      phone: phone || undefined,
      country_code: country_code
        ? (String(country_code).trim().startsWith("+")
            ? String(country_code).trim()
            : `+${String(country_code).replace(/\D/g, "")}`)
        : undefined,
      city: city || undefined,
      login_type: "email",
      verified_email: true,
      status: true,
      isDeleted: false,
      lastActive: new Date(),
      createdBy: adminId,
    });

    syncUserToEmailOctopus(newUser).catch(() => {});

    return successData(
      res,
      201,
      true,
      `User created with role(s): ${parsedRoles.map((r) => ROLE_NAMES[r]).join(", ")}`,
      sanitizeUser(newUser),
    );
  } catch (err) {
    console.warn("adminCreateUser error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

export const adminGetAllUsers = async (req, res) => {
  try {
    let {
      page = 1,
      limit = 10,
      role,
      status,
      deleted = "false",
      search,
      online,
      sortBy = "new",
    } = req.query;
    page = Math.max(1, parseInt(page, 10));
    limit = Math.min(100, Math.max(1, parseInt(limit, 10)));

    const query = {};

    if (deleted === "true") {
      query.isDeleted = true;
    } else {
      query.$or = [{ isDeleted: false }, { isDeleted: { $exists: false } }];
    }

    if (role) {
      const parsedRole = Number(role);
      if (VALID_ROLES.includes(parsedRole)) query.roles = { $in: [parsedRole] };
    }

    if (status !== undefined) query.status = status === "true";

    if (online === "true") query.isOnline = true;
    if (online === "false") query.isOnline = false;

    if (search) {
      const re = new RegExp(search, "i");
      const searchConditions = [{ name: re }, { email: re }, { phone: re }];
      if (query.$or) {
        query.$and = [{ $or: query.$or }, { $or: searchConditions }];
        delete query.$or;
      } else {
        query.$or = searchConditions;
      }
    }

    const sortOrder = sortBy === "old" ? 1 : -1;

    const [users, total] = await Promise.all([
      User.find(query)
        .select("-password -otp -otpCreatedAt -refreshTokenEncrypted")
        .populate("createdBy", "name email")
        .sort({ isOnline: -1, createdAt: sortOrder })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(query),
    ]);

    const mapped = users.map((u) => ({
      ...u,
      roleNames: (u.roles ?? []).map((r) => ROLE_NAMES[r] ?? "Unknown"),
    }));

    return successData(res, 200, true, "Users fetched successfully.", {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      users: mapped,
    });
  } catch (err) {
    console.warn("adminGetAllUsers error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

// get single user by id
export const adminGetUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select(
      "-password -otp -otpCreatedAt -refreshTokenEncrypted",
    );

    if (!user) return errorData(res, 404, false, "User not found.");

    const obj = user.toObject();
    obj.roleNames = (obj.roles ?? []).map((r) => ROLE_NAMES[r] ?? "Unknown");

    return successData(res, 200, true, "User fetched successfully.", obj);
  } catch (err) {
    console.warn("adminGetUserById error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

export const adminUpdateUser = async (req, res) => {
  try {
    const { name, email, phone, country_code, roles, city, status, password, permission, permissions } =
      req.body;

    const updateData = {};

    if (name !== undefined) updateData.name = name.trim();
    if (country_code !== undefined) {
      const s = String(country_code).trim();
      updateData.country_code = s.startsWith("+")
        ? s
        : `+${s.replace(/\D/g, "")}`;
    }
    if (city !== undefined) updateData.city = city;

    if (status !== undefined)
      updateData.status = status === true || status === "true";

    if (permission !== undefined || permissions !== undefined) {
      updateData.permission = Array.isArray(permission || permissions)
        ? (permission || permissions)
        : [];
    }

    // roles
    if (roles !== undefined) {
      if (!Array.isArray(roles) || roles.length === 0)
        return errorData(res, 400, false, "Roles must be a non-empty array.");

      const parsedRoles = [...new Set(roles.map(Number))];
      const invalidRoles = parsedRoles.filter((r) => !VALID_ROLES.includes(r));
      if (invalidRoles.length > 0)
        return errorData(
          res,
          400,
          false,
          `Invalid role(s): ${invalidRoles.join(", ")}`,
        );
      const requesterRoles = req.user?.roles || (req.user?.role ? [Number(req.user.role)] : [5]);
      if (parsedRoles.includes(ROLES.ADMIN) && !requesterRoles.includes(ROLES.ADMIN))
        return errorData(
          res,
          403,
          false,
          "Only Admin can assign Admin role.",
        );

      updateData.roles = parsedRoles;
    }

    // email — check uniqueness
    if (email !== undefined) {
      const normalised = email.toLowerCase().trim();
      const conflict = await User.findOne({
        email: normalised,
        _id: { $ne: req.params.id },
      });
      if (conflict)
        return errorData(res, 409, false, "Email is already in use.");
      updateData.email = normalised;
    }

    // phone — check uniqueness
    if (phone !== undefined) {
      const conflict = await User.findOne({
        phone,
        _id: { $ne: req.params.id },
      });
      if (conflict)
        return errorData(res, 409, false, "Phone number is already in use.");
      updateData.phone = phone;
    }

    // password reset by admin
    if (password !== undefined) {
      if (!isStrongPassword(password))
        return errorData(
          res,
          400,
          false,
          "Password must be 8+ chars with uppercase, lowercase, number and special character.",
        );
      updateData.password = await bcrypt.hash(password, SALT_ROUNDS);
    }

    const updated = await User.findByIdAndUpdate(
      req.params.id,
      { $set: updateData },
      { new: true, runValidators: true },
    ).select("-password -otp -otpCreatedAt -refreshTokenEncrypted");

    if (!updated) return errorData(res, 404, false, "User not found.");

    const obj = updated.toObject();
    obj.roleNames = (obj.roles ?? []).map((r) => ROLE_NAMES[r] ?? "Unknown");

    return successData(res, 200, true, "User updated successfully.", obj);
  } catch (err) {
    console.warn("adminUpdateUser error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

//
export const adminDeleteUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return errorData(res, 404, false, "User not found.");

    if (user.isDeleted)
      return errorData(res, 400, false, "User is already deleted.");

    user.isDeleted = true;
    user.status = false;
    user.deletedAt = new Date();
    await user.save();

    return successData(res, 200, true, "User deleted successfully.");
  } catch (err) {
    console.warn("adminDeleteUser error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

//
export const adminRestoreUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return errorData(res, 404, false, "User not found.");

    if (!user.isDeleted)
      return errorData(res, 400, false, "User is not deleted.");

    user.isDeleted = false;
    user.status = true;
    user.deletedAt = null;
    await user.save();

    return successData(
      res,
      200,
      true,
      "User restored successfully.",
      sanitizeUser(user),
    );
  } catch (err) {
    console.warn("adminRestoreUser error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};
