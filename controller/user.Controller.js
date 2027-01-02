import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import User from "../model/userSchema.js";
import { BACKEND_BASE_URL, ROLE_NAMES, ROLES } from "../services/constant.js";
import createJwtToken from "../utils/generateToken.js";
import {
  addUserLog,
  errorData,
  generateOTP,
  successData,
} from "../services/helper.js";
import { validateUser } from "../validations/user.Validator.js";
import {
  sendOTPMail,
  sendResendOTPMail,
  sendSuccessMail,
} from "../utils/sendMail.js";
import { syncUserToEmailOctopus } from "../modules/email-octopus/emailOctopus.service.js";
const OTP_VALIDITY_MINUTES = 10;

export const login = async (req, res) => {
  // console.log("LOGIN BODY:", req.body);

  try {
    const { email, password } = req.body;

    // 🔎 Check user
    const user = await User.findOne({
      email,
      deletedAt: null,
      isDeleted: { $ne: true },
    });

    if (!user) {
      return errorData(
        res,
        401,
        false,
        "This email is not registered. Please sign up.",
      );
    }

    // 🔐 Check password
    if (!user.password) {
      return errorData(
        res,
        401,
        false,
        "This account does not use password login.",
      );
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return errorData(
        res,
        401,
        false,
        "Incorrect password. Please try again.",
      );
    }

    // 🪙 Create JWT
    const authToken = createJwtToken(user);

    // 🍪 Set cookie
    const isProduction = process.env.NODE_ENV === "production";
    res.cookie("authToken", authToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? "none" : "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: "/",
    });

    if (!user?.verified_email) {
      const otp = generateOTP();
      user.otp = otp;
      user.otpCreatedAt = new Date();
      await user.save();

      try {
        console.log("Sending OTP email to:", email);
        // NOTE: it's unsafe to send plaintext passwords in real apps — consider sending a password-reset link or templated welcome email without password.
        await sendOTPMail(email, user?.name, otp);
        console.log("OTP email sent successfully");
      } catch (mailErr) {
        console.warn("sendMail failed:", mailErr?.message || mailErr);
      }
    }

    // 📝 Update user login status & timestamps
    user.isOnline = true;
    user.lastLoginAt = new Date();
    user.lastSeen = new Date();
    await user.save();

    // 📝 Save login log
    try {
      await addUserLog(user, req);
    } catch (logError) {
      console.warn("Failed to save login log:", logError.message);
    }

    return successData(res, 200, true, "Login successful", {
      user,
      authToken,
    });
  } catch (err) {
    console.warn("LOGIN ERROR:", err);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const logout = async (req, res) => {
  try {
    const rawToken =
      req.headers?.authorization?.replace("Bearer ", "") ||
      req.cookies?.authToken;

    let userId = req.body?.userId || req.user?._id || req.user?.id;

    if (rawToken && !userId) {
      // 1. Try verify with SECRET_KEY
      try {
        const decoded = jwt.verify(rawToken, SECRET_KEY || process.env.SECRET_KEY || "anything");
        userId = decoded?.user?.id || decoded?.user?._id || decoded?.id || decoded?._id;
      } catch (err1) {
        // 2. Try verify with JWT_KEY
        try {
          const decoded = jwt.verify(rawToken, JWT_KEY || process.env.JWT_KEY || "AddressGuru@AE");
          userId = decoded?.user?.id || decoded?.user?._id || decoded?.id || decoded?._id;
        } catch (err2) {
          // 3. Fallback to decode without verification (safe for logging out)
          try {
            const decoded = jwt.decode(rawToken);
            userId = decoded?.user?.id || decoded?.user?._id || decoded?.id || decoded?._id;
          } catch (err3) {
            // ignore
          }
        }
      }
    }

    if (userId) {
      await User.findByIdAndUpdate(userId, {
        isOnline: false,
        lastLogoutAt: new Date(),
        lastSeen: new Date(),
      });
      console.log(`✅ User ${userId} marked offline on logout`);
    } else if (req.body?.email) {
      await User.findOneAndUpdate(
        { email: req.body.email },
        { isOnline: false, lastLogoutAt: new Date(), lastSeen: new Date() },
      );
      console.log(`✅ User email ${req.body.email} marked offline on logout`);
    }

    // 🔥 Clear JWT cookie
    const isProduction = process.env.NODE_ENV === "production";
    res.clearCookie("authToken", {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? "none" : "lax",
      path: "/",
    });
    // Also clear cookie without path in case stale cookie was set on /api/user
    res.clearCookie("authToken", {
      httpOnly: true,
    });

    return successData(res, 200, true, "Logout successful");
  } catch (err) {
    console.warn("Logout Error:", err);
    return res.status(500).json({
      status: false,
      message: "Server error",
    });
  }
};

export const registerAdmin = async (req, res) => {
  try {
    // Check if admin already exists
    const existingAdmin = await User.findOne({
      email: "agent@agent.com",
    });
    if (existingAdmin) {
      return res.status(400).json({
        success: false,
        message: "Admin already exists",
        email: "agent@agent.com",
      });
    }
    // Default admin credentials
    const defaultPassword = "agent@123456";
    const hashedPassword = await bcrypt.hash(defaultPassword, 10);

    // Create admin user
    const admin = await User.create({
      email: "agent@agent.com",
      password: hashedPassword,
      name: "System Admin",
      roles: [5], // Make sure this matches your ROLES.ADMIN value
      verified_email: true,
      verified_phone: false,
      login_type: "email",
      status: true,
    });

    return res.status(201).json({
      success: true,
      message: "Admin created successfully",
      credentials: {
        email: "agent@agent.com",
        password: defaultPassword,
        note: "Please change this password after first login",
      },
      adminId: admin._id,
    });
  } catch (error) {
    console.warn("Error creating admin:", error);
    return res.status(500).json({
      success: false,
      message: "Error creating admin",
      error: error.message,
    });
  }
};

export const register = async (req, res) => {
  try {
    const { error, value } = validateUser.validate(req.body, {
      abortEarly: true,
    });

    if (error) {
      return successData(res, 400, false, error.details[0].message);
    }
    console.log("Value :", value);
    const {
      name,
      email,
      phone,
      country_code,
      whatsapp_same,
      password,
      avatar,
      role: rawRole,
      login_type,
      provider,
      providerId,
      profile_bio,
      profile_website,
      profile_location_emirate,
      profile_location_area,
      membership_type,
      membership_expiresAt,
      registrationSource,
      // preferences and others can be added as needed
    } = value;

    const normalizedEmail = String(email || "").trim().toLowerCase();
    const activeFilter = { deletedAt: null, isDeleted: { $ne: true } };

    // check duplicate email among active users
    const existing = await User.findOne({
      email: normalizedEmail,
      ...activeFilter,
    });
    if (existing) {
      return successData(
        res,
        409,
        false,
        "This email is already registered. Try logging in.",
      );
    }

    const rawCc = (country_code || "+971").toString().trim();
    const ccDigits = rawCc.replace(/\D/g, "") || "971";
    const formattedCc = `+${ccDigits}`;

    const cleanPhone = phone ? String(phone).trim() : "";
    const phoneDigits = cleanPhone.replace(/\D/g, "");
    const nationalDigits =
      phoneDigits.startsWith(ccDigits) && phoneDigits.length > ccDigits.length + 5
        ? phoneDigits.slice(ccDigits.length)
        : phoneDigits;
    const noLeadingZero = nationalDigits.replace(/^0+/, "");

    const variantSet = new Set();
    if (cleanPhone) {
      variantSet.add(cleanPhone);
      variantSet.add(cleanPhone.replace(/[\s\-()]/g, ""));
    }
    if (phoneDigits) {
      variantSet.add(phoneDigits);
      variantSet.add(`+${phoneDigits}`);
    }
    if (nationalDigits) {
      variantSet.add(nationalDigits);
      variantSet.add(`${formattedCc}${nationalDigits}`);
      variantSet.add(`${ccDigits}${nationalDigits}`);
    }
    if (noLeadingZero) {
      variantSet.add(noLeadingZero);
      variantSet.add(`0${noLeadingZero}`);
      variantSet.add(`${formattedCc}${noLeadingZero}`);
      variantSet.add(`${ccDigits}${noLeadingZero}`);
      variantSet.add(`${formattedCc}0${noLeadingZero}`);
    }
    const phoneVariants = Array.from(variantSet)
      .filter(Boolean)
      .map((p) => ({ phone: p }));

    // check duplicate phone among active users if provided
    if (cleanPhone && phoneVariants.length > 0) {
      const existingPhone = await User.findOne({
        ...activeFilter,
        $or: phoneVariants,
      });
      if (existingPhone) {
        return successData(
          res,
          409,
          false,
          "This phone number is already registered.",
        );
      }
    }

    // Check if a soft-deleted user holds this email so we can reactivate cleanly
    const deletedUserByEmail = await User.findOne({
      email: normalizedEmail,
      $or: [{ deletedAt: { $ne: null } }, { isDeleted: true }],
    });

    // Free up phone from any other soft-deleted user to avoid E11000 unique index collision
    if (cleanPhone && phoneVariants.length > 0) {
      await User.updateMany(
        {
          ...(deletedUserByEmail ? { _id: { $ne: deletedUserByEmail._id } } : {}),
          $or: [{ deletedAt: { $ne: null } }, { isDeleted: true }],
          $and: [{ $or: phoneVariants }],
        },
        { $unset: { phone: 1 } },
      );
    }

    // hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    const otp = generateOTP();

    // Build user payload matching your User schema
    const userPayload = {
      name,
      email: normalizedEmail,
      ...(cleanPhone ? { phone: cleanPhone } : {}),
      country_code: formattedCc,
      whatsapp_same,
      password: hashedPassword,
      avatar,
      login_type,
      provider,
      providerId,
      profile_bio,
      profile_website,
      profile_location_emirate,
      profile_location_area,
      membership_type,
      membership_expiresAt,
      registrationSource: registrationSource || req.body.registrationSource || {
        source: "Direct Register (/register)",
      },
      status: true,
      deletedAt: null,
      isDeleted: false,
      verified_email: false,
      verified_phone: false,
      otp,
      otpCreatedAt: new Date(),
      lastActive: Date.now(),
    };

    // Reactivate soft-deleted account or create new user
    const user = deletedUserByEmail
      ? await User.findByIdAndUpdate(
          deletedUserByEmail._id,
          { $set: userPayload },
          { new: true },
        )
      : await User.create(userPayload);

    // Non-blocking EmailOctopus sync for pure `user` role accounts
    syncUserToEmailOctopus(user).catch(() => {});

    console.log("OTP ::--->>", otp);

    // Send welcome mail (optional). sendMail should be implemented to not expose passwords.

    // // NOTE: it's unsafe to send plaintext passwords in real apps — consider sending a password-reset link or templated welcome email without password.

    try {
      console.log("Sending OTP email to:", email);
      // NOTE: it's unsafe to send plaintext passwords in real apps — consider sending a password-reset link or templated welcome email without password.
      await sendOTPMail(email, name, otp);
      console.log("OTP email sent successfully");
    } catch (mailErr) {
      console.warn("sendMail failed:", mailErr?.message || mailErr);
    }

    // Remove password from response
    const userResponse = user.toObject();
    delete userResponse.password;

    return successData(
      res,
      200,
      true,
      "OTP has been successfully sent to your registered email address.",
      { email },
    );

    // return successData(
    //   res,
    //   201,
    //   true,
    //   "Registered successfully!",
    //   userResponse
    // );
  } catch (err) {
    console.warn("Register error:", err);

    if (err?.code === 11000) {
      const dupKeys = Object.keys(err?.keyPattern || err?.keyValue || {});
      const errMsg = String(err?.message || "");
      if (dupKeys.includes("phone") || /phone/i.test(errMsg)) {
        return errorData(
          res,
          409,
          false,
          "This phone number is already registered.",
        );
      }
      if (dupKeys.includes("email") || /email/i.test(errMsg)) {
        return errorData(
          res,
          409,
          false,
          "This email is already registered. Try logging in.",
        );
      }
      return errorData(
        res,
        409,
        false,
        "An account with these details already exists.",
      );
    }

    if (err?.name === "ValidationError") {
      const firstErr = Object.values(err.errors || {})[0];
      return errorData(
        res,
        400,
        false,
        firstErr?.message || "Invalid registration details.",
      );
    }

    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

export const verifyOTP = async (req, res, next) => {
  const { email, otp } = req.body;

  if (!email) {
    return res
      .status(400)
      .json({ status: false, message: "Email is required." });
  }

  if (!otp || otp.length !== 6) {
    return res.status(400).json({
      status: false,
      message: "OTP is required and must be a 6-digit code.",
    });
  }

  try {
    // Check if the user exists
    const user = await User.findOne({ email });

    if (!user) {
      return res
        .status(404)
        .json({ status: false, message: "User not found." });
    }

    // Check if OTP has expired
    const now = new Date();
    const otpCreatedAt = user.otpCreatedAt;
    const expiryTime = new Date(
      otpCreatedAt.getTime() + OTP_VALIDITY_MINUTES * 60000,
    );

    if (now > expiryTime) {
      return res.status(400).json({
        status: false,
        message: "OTP has expired. Please request a new one.",
      });
    }

    // Verify OTP matches
    if (user.otp !== otp) {
      return res
        .status(400)
        .json({ status: false, message: "Invalid OTP. Please try again." });
    }

    user.otp = null;
    user.verified_email = true;

    await user.save();

    try {
      await sendSuccessMail(user?.name);
    } catch (mailErr) {
      console.warn("sendMail failed:", mailErr?.message || mailErr);
    }

    return res
      .status(200)
      .json({ status: true, message: "OTP Verify successfully." });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

export const forgotPassword = async (req, res) => {
  console.log("LOGIN REQUEST BODY:", req?.body);

  try {
    const { email } = req.body;

    // 1. Check if email is provided
    if (!email || typeof email !== "string") {
      return errorData(res, 400, false, "Email address is required.");
    }

    // 2. Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return errorData(res, 400, false, "Please enter a valid email address.");
    }

    // 3. Check if user exists
    const user = await User.findOne({ email });
    if (!user) {
      return errorData(
        res,
        404,
        false,
        "No account found with this email address.",
      );
    }

    // 4. Generate OTP
    const otp = generateOTP();
    user.otp = otp;
    user.otpCreatedAt = new Date();
    await user.save();

    // 5. Send OTP email
    await sendResendOTPMail(email, user?.name, otp);
    // await sendSuccessMail(email, "Chirag");

    // 6. Respond success

    return successData(
      res,
      200,
      true,
      "OTP has been successfully sent to your registered email address.",
      {
        email,
      },
    );
  } catch (err) {
    console.warn("Forgot password error:", err);
    res.status(500).json({
      status: false,
      message: "An unexpected error occurred. Please try again later.",
      error: err.message,
    });
  }
};

export const resendOTP = async (req, res) => {
  console.log("LOGIN RQQ BOODYY :", req?.body);

  try {
    const { email } = req.body;

    if (!email) {
      return errorData(res, 400, false, "Email address is required.");
    }

    const user = await User.findOne({ email });
    if (!user) {
      return errorData(
        res,
        404,
        false,
        "Sorry! We couldn't find your account.",
      );
    }

    // Generate OTP and prepare user payload
    const otp = generateOTP();
    // await User.updateOne({ _id: user._id }, { $set: { otp } });
    user.otp = otp;
    user.otpCreatedAt = new Date();
    await user.save();

    await sendResendOTPMail(email, user?.name, otp);

    return successData(
      res,
      200,
      true,
      "New OTP has been successfully sent to your registered email address.",
      {
        email,
      },
    );
  } catch (err) {
    return res
      .status(500)
      .json({ message: "Server error", error: err.message });
  }
};

export const setNewPassword = async (req, res) => {
  console.log("REQQ BODYY :", req?.body);
  const { email, newPassword } = req.body;

  if (!email) {
    return errorData(res, 400, false, "Email is required.");
  }
  if (!newPassword) {
    return errorData(res, 400, false, "New password is required.");
  }

  try {
    const user = await User.findOne({ email });
    // console.log("USERRR :", user);

    if (!user) {
      return errorData(res, 404, false, "No account found with this email.");
    }

    // Optional: prevent using same password again
    const isSame = await bcrypt.compare(newPassword, user.password);
    if (isSame) {
      return errorData(
        res,
        400,
        false,
        "New password must be different from the previous password.",
      );
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    user.password = hashedPassword;
    await user.save();

    return successData(res, 200, true, "Password has been reset successfully.");
  } catch (err) {
    console.warn("Set New Password Error:", err);
    return res.status(500).json({
      status: false,
      message: "Server error. Please try again later.",
    });
  }
};

export const changePassword = async (req, res) => {
  try {
    console.log("REQQ BODY ::", req.body);
    console.log("REQQ USER ::", req.user);
    const userInfo = req?.user;
    const userId = userInfo?.id;

    const { oldPassword, newPassword } = req.body;

    if (!oldPassword || !newPassword) {
      return successData(res, 400, false, "Old and new password are required.");
    }

    const user = await User.findById(userId);
    if (!user) return successData(res, 404, false, "User not found.");

    const isMatch = await bcrypt.compare(oldPassword, user.password);
    if (!isMatch)
      return successData(res, 400, false, "Old password is incorrect.");

    const hashed = await bcrypt.hash(newPassword, 10);
    user.password = hashed;
    await user.save();

    return successData(res, 200, true, "Password changed successfully.");
  } catch (err) {
    console.warn("Change password error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

export const getUserDetails = async (req, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return errorData(res, 401, false, "Unauthorized");
    }

    const user = await User.findById(userId).select(
      "-password -otp -otpCreatedAt",
    );

    if (!user) {
      return errorData(res, 404, false, "User not found.");
    }

    return successData(
      res,
      200,
      true,
      "User details fetched successfully.",
      user,
    );
  } catch (err) {
    console.warn("Get user details error:", err);
    return errorData(res, 500, false, "Server Error");
  }
};

export const updateProfile = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return errorData(res, 401, false, "Unauthorized");
    }

    const user = await User.findById(userId);
    if (!user) {
      return errorData(res, 404, false, "User not found.");
    }

    const updateData = {};

    // ✅ Parse JSON fields FIRST
    if (req.body.socialLinks) {
      try {
        const parsed = JSON.parse(req.body.socialLinks);
        // Remove _id if it exists
        delete parsed._id;
        updateData.socialLinks = parsed;
      } catch {
        return errorData(res, 400, false, "Invalid socialLinks format");
      }
    }

    if (req.body.hobbies) {
      try {
        updateData.hobbies = JSON.parse(req.body.hobbies);
      } catch {
        return errorData(res, 400, false, "Invalid hobbies format");
      }
    }

    // ✅ Only NON-JSON fields here
    const allowedFields = [
      "name",
      "phone",
      "dob",
      "city",
      "designation",
      "profile_bio",
      "country_code",
      "whatsapp_same",
    ];

    for (let key of allowedFields) {
      if (req.body[key] !== undefined) {
        updateData[key] = req.body[key];
      }
    }

    // ✅ EMAIL
    if (req.body.email) {
      const email = req.body.email.trim().toLowerCase();
      const existingUser = await User.findOne({
        email,
        _id: { $ne: userId },
      });
      if (existingUser) {
        return errorData(res, 400, false, "Email already in use.");
      }
      updateData.email = email;
    }

    // ✅ PASSWORD
    if (req.body.newPassword) {
      const { oldPassword, newPassword } = req.body;
      if (!oldPassword) {
        return errorData(res, 400, false, "Old password required");
      }
      const isMatch = await bcrypt.compare(oldPassword, user.password);
      if (!isMatch) {
        return errorData(res, 400, false, "Old password incorrect");
      }
      const salt = await bcrypt.genSalt(10);
      updateData.password = await bcrypt.hash(newPassword, salt);
    }

    // ✅ IMAGE
    if (req?.file) {
      const allowedMimeTypes = ["image/jpeg", "image/png", "image/webp"];
      if (!allowedMimeTypes.includes(req.file.mimetype)) {
        return errorData(res, 400, false, "Invalid image format.");
      }
      updateData.avatar = req.file.path.replace(/\\/g, "/");
    }

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $set: updateData },
      { new: true, runValidators: true },
    ).select("-password -otp -otpCreatedAt");

    return successData(res, 200, true, "Profile updated", updatedUser);
  } catch (err) {
    console.warn("Update profile error:", err);
    return errorData(res, 500, false, "Server Error", null, err?.message);
  }
};

/// MASTER ADMIN ///////

// ✅ GET ALL USERS (with pagination & filters)
export const getAllUsers = async (req, res) => {
  try {
    const { page = 1, limit = 10, role, status, search } = req.query;
    const query = { deletedAt: null };

    if (role) query.role = { $in: [Number(role)] };
    if (status) query.status = status === "true";
    if (search)
      query.$or = [
        { name: new RegExp(search, "i") },
        { email: new RegExp(search, "i") },
        { phone: new RegExp(search, "i") },
      ];

    const users = await User.find(query)
      .skip((page - 1) * limit)
      .limit(Number(limit))
      .sort({ createdAt: -1 })
      .lean(); // ⭐ FIX: return plain objects

    const mappedUsers = users.map((u) => ({
      ...u,
      roleName: ROLE_NAMES[u.role] || "UNKNOWN",
    }));

    const total = await User.countDocuments(query);

    return successData(res, 200, true, "Users fetched successfully.", {
      total,
      users: mappedUsers,
    });
  } catch (error) {
    return errorData(res, 500, false, "Server Error", null, error?.message);
  }
};

// ✅ GET USER DETAILS BY ID
export const getUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);

    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "User not found" });

    res.status(200).json({ success: true, user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ✅ UPDATE USER (admin update)
export const updateUser = async (req, res) => {
  try {
    const allowedFields = [
      "name",
      "email",
      "phone",
      "role",
      "status",
      "membership_type",
      "city",
      "permission",
    ];
    const updateData = {};

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) updateData[field] = req.body[field];
    }

    const user = await User.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
    });

    if (!user) return errorData(res, 404, false, "User not found");

    return successData(res, 200, true, "Profile updated successfully.", user);
  } catch (error) {
    return errorData(res, 500, false, "Server Error", null, error?.message);
  }
};

// ✅ SOFT DELETE USER (set deletedAt)
export const deleteUser = async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { deletedAt: new Date(), status: false },
      { new: true },
    );

    if (!user) return errorData(res, 404, false, "User not found");

    return successData(res, 200, true, "User Deleted successfully.", user);
  } catch (error) {
    return errorData(res, 500, false, "Server Error", null, error?.message);
  }
};

// ✅ RESTORE USER (remove deletedAt)
export const restoreUser = async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { deletedAt: null, status: true },
      { new: true },
    );

    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "User not found" });

    res.status(200).json({
      success: true,
      message: "User restored successfully",
      user,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
