// routes/authGoogle.js
import express from "express";
import axios from "axios";
import querystring from "querystring";
import { createSessionToken, setSessionCookie } from "../utils/session.js";
import User from "../model/userSchema.js";
import crypto from "crypto";
import {
  APP_BASE_URL,
  APP_BUNDLE_ID,
  APPLE_AUTH_URL,
  APPLE_CLIENT_ID,
  APPLE_KEY_ID,
  APPLE_PRIVATE_KEY_PATH,
  APPLE_TEAM_ID,
  APPLE_TOKEN_URL,
  BACKEND_BASE_URL,
  GOOGLE_AUTH_URL,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_IOS_CLIENT_ID,
  GOOGLE_TOKEN_URL,
  GOOGLE_USERINFO_URL,
} from "../services/constant.js";
import { OAuth2Client } from "google-auth-library";
import appleSignin from "apple-signin-auth";
import createJwtToken from "../utils/generateToken.js";
import { syncUserToEmailOctopus } from "../modules/email-octopus/emailOctopus.service.js";

const router = express.Router();

function genState() {
  return crypto.randomBytes(16).toString("hex");
}

function createClientSecret() {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: APPLE_TEAM_ID,
    iat: now,
    exp: now + 15777000, // 6 months recommended max
    aud: "https://appleid.apple.com",
    sub: APPLE_CLIENT_ID,
  };
  const header = {
    kid: APPLE_KEY_ID,
    alg: "ES256",
  };
  return jwt.sign(payload, privateKey, { algorithm: "ES256", header });
}

// Load private key content (p8)
// const privateKey = fs.readFileSync(APPLE_PRIVATE_KEY_PATH, "utf8");
const privateKey = "";

async function findOrCreateUser({
  provider,
  providerId,
  email,
  firstName = "",
  lastName = "",
  displayName = "",
  avatarUrl,
  registrationSource,
}) {
  const nameToSave = displayName || `${firstName} ${lastName}`.trim();
  const cleanEmail = email ? String(email).toLowerCase().trim() : null;
  const strProviderId = providerId ? String(providerId) : null;
  const now = new Date();

  // 1️⃣ Match by provider (already linked via socialLogins array OR top-level fields)
  let user = null;
  if (strProviderId) {
    user = await User.findOne({
      $or: [
        { "socialLogins.provider": provider, "socialLogins.providerId": strProviderId },
        { provider: provider, providerId: strProviderId },
      ],
    });
  }

  // 2️⃣ Match by email (MAIN RULE)
  if (!user && cleanEmail) {
    user = await User.findOne({ email: cleanEmail });
  }

  if (user) {
    // Ensure socialLogins is initialized as an array
    if (!Array.isArray(user.socialLogins)) {
      user.socialLogins = [];
    }

    const alreadyLinked = strProviderId && user.socialLogins.some(
      (s) => s.provider === provider && String(s.providerId) === strProviderId,
    );

    if (!alreadyLinked && strProviderId) {
      user.socialLogins.push({ provider, providerId: strProviderId });
    }

    if (!user.provider) user.provider = provider;
    if (!user.providerId && strProviderId) user.providerId = strProviderId;

    // Sync missing info
    if (!user.name && nameToSave) user.name = nameToSave;
    if (!user.avatar && avatarUrl) user.avatar = avatarUrl;
    if (!user.login_type || user.login_type === "email") {
      user.login_type = provider; // upgrade to social login preference
    }

    // Always restore, activate and refresh login session
    user.deletedAt = null;
    user.verified_email = true;
    user.status = true;
    user.isOnline = true;
    user.lastActive = now;
    user.lastLoginAt = now;
    user.lastSeen = now;
    await user.save();
    return user;
  }

  // 3️⃣ Create new user
  user = await User.create({
    name: nameToSave,
    email: cleanEmail,
    login_type: provider,
    username: cleanEmail?.split("@")[0] || `${provider}_${strProviderId ? strProviderId.slice(0, 6) : Date.now()}`,
    avatar: avatarUrl || undefined,
    provider,
    providerId: strProviderId || undefined,
    socialLogins: strProviderId ? [{ provider, providerId: strProviderId }] : [],
    password: null,
    verified_email: true,
    registrationSource: registrationSource || {
      source: `${provider.charAt(0).toUpperCase() + provider.slice(1)} Social Signup`,
    },
    status: true,
    isOnline: true,
    lastLoginAt: now,
    lastSeen: now,
    lastActive: now,
  });

  syncUserToEmailOctopus(user).catch(() => {});

  return user;
}

router.get("/", (req, res) => {
  res.send(`
    <h1 style="text-align:center;">
      Welcome to AddressGuru UAE Backend Social Login Router
    </h1>
  `);
});

router.get("/google", (req, res) => {
  const state = genState();
  res.cookie("oauth_state", state, { httpOnly: true, maxAge: 5 * 60 * 1000 });
  const params = {
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: `${BACKEND_BASE_URL}/social-login/google/callback`,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  };
  res.redirect(`${GOOGLE_AUTH_URL}?${querystring.stringify(params)}`);
});

router.get("/google/callback", async (req, res) => {
  console.log("REQQ QUERY :;", req?.query);
  const { code, state } = req.query;
  const savedState = req.cookies.oauth_state;
  res.clearCookie("oauth_state");

  if (!state || state !== savedState) {
    return res.status(400).send("Invalid state");
  }

  try {
    const tokenResp = await axios.post(
      GOOGLE_TOKEN_URL,
      querystring.stringify({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: `${BACKEND_BASE_URL}/social-login/google/callback`,
        grant_type: "authorization_code",
      }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
    );

    const { id_token, access_token, refresh_token } = tokenResp.data;

    const userInfoResp = await axios.get(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${access_token}` },
    });

    const userInfo = userInfoResp.data;

    const user = await findOrCreateUser({
      provider: "google",
      providerId: userInfo.sub,
      email: userInfo.email,
      displayName: userInfo.name,
      avatarUrl: userInfo.picture,
    });

    if (refresh_token) {
      // encrypt and store
      user.refreshTokenEncrypted = encrypt(refresh_token);
      await user.save();
    }

    const sessionToken = createJwtToken(user);
    setSessionCookie(res, sessionToken);
    res.cookie("authToken", sessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: "/",
    });

    // Redirect to frontend app
    res.redirect(`${APP_BASE_URL}/auth/success`);
  } catch (err) {
    console.warn(err.response?.data || err);
    res.redirect(`${APP_BASE_URL}/auth/error`);
  }
});

router.get("/apple", (req, res) => {
  const state = genState();
  res.cookie("oauth_state", state, { httpOnly: true, maxAge: 5 * 60 * 1000 });
  const params = {
    response_type: "code id_token",
    response_mode: "form_post", // apple allows form_post or query
    client_id: APPLE_CLIENT_ID,
    redirect_uri: `${BACKEND_BASE_URL}/social-login/apple/callback`,
    scope: "name email",
    state,
    nonce: crypto.randomBytes(16).toString("hex"),
  };
  res.redirect(`${APPLE_AUTH_URL}?${querystring.stringify(params)}`);
});

router.post(
  "/apple/callback",
  express.urlencoded({ extended: true }),
  async (req, res) => {
    const { code, state, id_token } = req.body; // Apple may provide id_token
    const savedState = req.cookies.oauth_state;
    res.clearCookie("oauth_state");

    if (!state || state !== savedState) {
      return res.status(400).send("Invalid state");
    }

    try {
      // Exchange code for tokens
      const clientSecret = createClientSecret();
      const tokenResp = await axios.post(
        APPLE_TOKEN_URL,
        querystring.stringify({
          client_id: APPLE_CLIENT_ID,
          client_secret: clientSecret,
          code,
          grant_type: "authorization_code",
          redirect_uri: `${BACKEND_BASE_URL}/social-login/apple/callback`,
        }),
        { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
      );

      const {
        id_token: appleIdToken,
        access_token,
        refresh_token,
      } = tokenResp.data;
      // Verify appleIdToken (it's a JWT) - verify signature using Apple's publicly available keys (kid header)
      // For brevity, you can verify with a library that handles JWKS; or decode id_token to get sub (apple user id) and email
      const decoded = jwt.decode(appleIdToken);

      // decoded.sub is unique Apple user id
      let user = await User.findOne({
        provider: "apple",
        providerId: decoded.sub,
      });
      if (!user) {
        // Apple returns name only during first sign-in via the initial POST; if not available, you may prompt user to complete profile
        user = await User.create({
          provider: "apple",
          providerId: decoded.sub,
          email: decoded.email || undefined,
          name: decoded.name || undefined,
          createdAt: new Date(),
        });
        syncUserToEmailOctopus(user).catch(() => {});
      } else {
        user.lastLoginAt = new Date();
        await user.save();
      }

      // Optionally store refresh_token
      if (refresh_token) {
        user.refreshTokenEncrypted = encrypt(refresh_token);
        await user.save();
      }

      const sessionToken = createSessionToken(user);
      setSessionCookie(res, sessionToken);
      res.redirect(`${APP_BASE_URL}/auth/success`);
    } catch (err) {
      console.warn(err.response?.data || err);
      res.redirect(`${APP_BASE_URL}/auth/error`);
    }
  },
);

router.post("/auth/exchange", async (req, res) => {
  const {
    provider,
    idToken,
    accessToken,
    identityToken,
    code,
    redirect_uri,
    email,
    fullName,
    lastName,
    platform,
  } = req?.body;

  console.log("REQQ BODYYY ::", req?.body);

  try {
    let userData = null;

    /* ===================== GOOGLE ===================== */
    if (provider === "google") {
      if (idToken) {
        const clientId =
          platform === "ios" ? GOOGLE_IOS_CLIENT_ID : GOOGLE_CLIENT_ID;
        const client = new OAuth2Client(clientId);
        const ticket = await client.verifyIdToken({
          idToken,
          audience: clientId,
        });
        const g = ticket.getPayload();
        userData = {
          provider: "google",
          providerId: g?.sub,
          email: g?.email,
          firstName: g?.given_name,
          lastName: g?.family_name,
          displayName: g?.name,
          avatarUrl: g?.picture,
        };
      } else if (accessToken) {
        // Fetch user info using access token
        const userInfoResp = await axios.get(GOOGLE_USERINFO_URL, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const g = userInfoResp.data;
        userData = {
          provider: "google",
          providerId: g?.sub || g?.id,
          email: g?.email,
          firstName: g?.given_name,
          lastName: g?.family_name,
          displayName: g?.name,
          avatarUrl: g?.picture,
        };
      }
    }

    /* ===================== APPLE ===================== */
    if (provider === "apple") {
      const decoded = await appleSignin.verifyIdToken(identityToken, {
        audience: APP_BUNDLE_ID,
      });

      userData = {
        provider: "apple",
        providerId: decoded?.sub,
        email: email || decoded?.email || null, // may be null
        firstName: fullName || "",
        lastName: lastName || "",
        displayName: fullName || "",
      };
    }

    if (!userData) {
      return res.status(400).json({ error: "unsupported provider" });
    }

    console.log("USER DATTA ::", userData);

    /* ===================== FINAL LINK / CREATE ===================== */
    const user = await findOrCreateUser({
      ...userData,
      registrationSource: req.body?.registrationSource,
    });
    const sessionToken = createJwtToken(user);

    // 🍪 Set cookie
    res.cookie("authToken", sessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: "/",
    });

    // user.refreshTokens.push({ token: refreshToken });
    // await user.save();

    return res.status(200).json({
      success: true,
      data: {
        user: user,
        accessToken: sessionToken,
        authToken: sessionToken,
        token: sessionToken,
      },
      accessToken: sessionToken,
      authToken: sessionToken,
    });
  } catch (err) {
    console.warn("Google auth exchange error:", err.response?.data || err.message || err);
    return res.status(500).json({
      error: "auth_exchange_failed",
      message: err?.message || "Google authentication failed",
    });
  }
});

export default router;
