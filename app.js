import { fileURLToPath } from "url";
import path, { dirname, join } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

import createError from "http-errors";
import express from "express";
import cookieParser from "cookie-parser";
import logs from "morgan";
import cors from "cors";
import logger from "./services/logger.js";

// import indexRouter from "./routes/index.js";
// import usersRouter from "./routes/users.js";

import masterAdminRouter from "./routes/masterAdmiRouter.js";
import usersRouter from "./routes/userRouter.js";
import citiesRouter from "./routes/citiesRouter.js";
import socialRouter from "./routes/socialRouter.js";
import categoryRouter from "./routes/categoriesRouter.js";
import connectDB from "./config/connectDB.js";
// import { API_PREFIX, ROLE_PREFIX } from "./services/constant.js";
import errorHandlerMiddleware from "./middleware/error-handler.middleware.js";
import subCategoriesRouter from "./routes/subCategoriesRouter.js";
// import { seedFeatures } from "./seeds/feature.seed.js";
import businessListingRouter from "./routes/businessListingRouter.js";
import jobsListingRouter from "./routes/jobsListingRouter.js";
import additionalFieldRouter from "./routes/additionalField.Router.js";
import featureRouter from "./routes/feature.Router.js";
import googleListingRoutes from "./routes/googleListingRouter.js";
import listingFeaturesRoutes from "./routes/listingFeatures.Router.js";
import jobApplicationRoutes from "./routes/jobApplicationRoutes.js";
import adminUserRouter from "./routes/adminUser.Router.js";
import marketplaceListingRouter from "./routes/marketplaceRouter.js";
import blogRouter from "./routes/blog.Router.js";
import propertyRouter from "./routes/property.Router.js";
import plansRouter from "./routes/plans.Router.js";
import statisticsRouter from "./routes/statistics.Routes.js";
import RoomsRouter from "./routes/rooms.Router.js";
import followUpRouter from "./routes/followUp.Router.js";
import followUpConfigRouter from "./routes/followUpConfig.Router.js";
import templateRouter from "./routes/template.Router.js";
import notificationRouter from "./routes/notification.Routes.js";
import seoContentRouter from "./routes/seoContent.Router.js";
import adminNotificationRouter from "./modules/admin-notifications/adminNotification.router.js";
import sitemapRouter from "./routes/sitemap.Router.js";
import searchRouter from "./modules/search/search.routes.js";
import { initializeFirebase } from "./services/firebase.js";
import paymentRouter from "./modules/payment/payment.routes.js";
import loggerMiddleware from "./modules/audit-logs/log.middleware.js";
import logRouter from "./modules/audit-logs/log.routes.js";
import { optionalAuth } from "./middleware/userAuth.js";
import brokenLinkScannerRoutes from "./modules/brokenlinkscanner/brokenlinkscanner.router.js";
import { startBrokenLinkCron } from "./modules/brokenlinkscanner/brokenlinkscanner.cron.js";
import aiSearchRouter from "./modules/ai-search/aiSearch.routes.js";
import { loadBusinessEmbeddingCache } from "./modules/ai-search/businessSearch.service.js";
import rateLimit from "express-rate-limit";
// import gbpTrackerRoutes from "./modules/gbp-tracker/gbpTracker.routes.js";

import whatsappRouter from "./modules/whatsapp/whatsapp.route.js";
import { restoreSessionOnBoot } from "./modules/whatsapp/services/whatsappClient.js";
import flashDealRoutes from "./modules/flash-deal/flashDeal.routes.js";
import "./modules/whatsapp/whatsapEventhandler.js"; // registers business-event listeners
import whatsappTemplateRouter from "./modules/whatsapp-template/whatsappTemplate.router.js";
import whatsappBulkRouter from "./modules/whatsapp-bulk/whatsappBulk.router.js";
import websiteAuditRouter from "./modules/website-audit/websiteAudit.router.js";
import contactUsRouter from "./routes/contactUs.Router.js";
import emailOctopusRouter from "./modules/email-octopus/emailOctopus.router.js";
import { startEmailOctopusAutoSyncCron } from "./modules/email-octopus/emailOctopus.service.js";

var app = express();

// ─── Startup Services ──────────────────────────────────────────────────────
// IMPORTANT: restoreSessionOnBoot MUST run after DB is connected.
// connectDB() is async; we hook into mongoose's 'open' event so WhatsApp
// session restore never races against the DB connection.
connectDB().then(() => {
  restoreSessionOnBoot();
  startEmailOctopusAutoSyncCron();
  // seedDefaultTemplates();

  // ── Sweep stale "online" users every 5 minutes ──────────────────────────
  // Marks isOnline=false for users whose lastSeen is older than 60 minutes.
  // This fixes the admin table showing users as "Online" after they close
  // their browser without explicitly logging out.
  const INACTIVITY_MS = 30 * 60 * 1000; // 30 minutes
  const sweepIdleUsers = async () => {
    try {
      const { default: User } = await import("./model/userSchema.js");
      const cutoff = new Date(Date.now() - INACTIVITY_MS);
      const result = await User.updateMany(
        { isOnline: true, lastSeen: { $lt: cutoff } },
        { $set: { isOnline: false } },
      );
      if (result.modifiedCount > 0) {
        console.log(
          `[session] Marked ${result.modifiedCount} idle user(s) offline`,
        );
      }
    } catch (err) {
      console.warn("[session] sweepIdleUsers failed:", err.message);
    }
  };
  setInterval(sweepIdleUsers, 5 * 60 * 1000); // every 5 minutes
  loadBusinessEmbeddingCache().catch((err) => {
    console.warn("loadBusinessEmbeddingCache error:", err.message);
  });
});
startBrokenLinkCron();
initializeFirebase();

// view engine setup
app.set("trust proxy", 1);
app.set("views", join(__dirname, "views"));
app.set("view engine", "jade");
const allowedOrigins = [
  "http://localhost:3000",
  "http://localhost:3002",
  "http://localhost:3001",
  "https://addressguru.ae",
  "*",
  // Add any other frontend origins here
];

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 min
  max: 300, // 300 requests per IP per 15 min across the whole API
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests, please try again later.",
  },
});

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests with no origin (mobile apps, Postman, curl, etc.)
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  }),
);

app.use(logs("dev"));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(loggerMiddleware);

app.use(globalLimiter);
app.use(cookieParser());
app.use(optionalAuth);
app.use(express.static(join(__dirname, "public")));

// Serve uploaded images publicly
// app.use("/uploads", express.static(path.join(process.cwd(), "public")));
app.use("/uploads", express.static(join(process.cwd(), "uploads")));
app.use("/api/uploads", express.static(join(process.cwd(), "uploads")));

app.get("/test-me", (req, res) => res.json({ message: "routing works" }));

app.get("/", async (req, res) => {
  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>AddressGuru UAE Backend</title>
      <style>
        body {
          font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
          background: #f0f2f5;
          color: #333;
          display: flex;
          align-items: center;
          justify-content: center;
          height: 100vh;
          margin: 0;
        }
        .container {
          text-align: center;
          background: white;
          padding: 2rem 3rem;
          box-shadow: 0 0 15px rgba(0, 0, 0, 0.1);
          border-radius: 10px;
        }
        h1 {
          color: #FF6E02;
        }
        p {
          font-size: 1.2rem;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <h1>🚀 AddressGuru UAE Backend</h1>
        <p>Server is up and running smoothly!</p>
      </div>
    </body>
    </html>
  `;
  return res.send(html);
});

app.use(`/additional-fields`, additionalFieldRouter);
app.use(`/master`, masterAdminRouter);
app.use(`/social-login`, socialRouter);
app.use(`/categories`, categoryRouter);
app.use(`/sub-categories`, subCategoriesRouter);
app.use(`/business-listing`, businessListingRouter);
app.use(`/whatsapp`, whatsappRouter);
app.use(`/whatsapp-template`, whatsappTemplateRouter);
app.use(`/whatsapp/templates`, whatsappTemplateRouter);
app.use(`/whatsapp-marketing`, whatsappBulkRouter);
app.use(`/whatsapp-bulk`, whatsappBulkRouter);

// app.use(`/${API_PREFIX}/${ROLE_PREFIX.USER}`, usersRouter);
app.use(`/user`, usersRouter);
app.use(`/marketplace`, marketplaceListingRouter);
app.use(`/cities`, citiesRouter);

app.use(`/jobs-listing`, jobsListingRouter);
app.use(`/admin/users`, adminUserRouter);
app.use(`/features`, featureRouter);
app.use(`/blogs`, blogRouter);
app.use(`/property-listings`, propertyRouter);
app.use(`/google-listing`, googleListingRoutes);

app.use(`/listing-features`, listingFeaturesRoutes);
app.use(`/`, listingFeaturesRoutes);
app.use(`/applications`, jobApplicationRoutes);
app.use(`/plans`, plansRouter);
app.use(`/statistics`, statisticsRouter);
app.use("/rooms", RoomsRouter);
app.use("/seo-content", seoContentRouter);
app.use("/sitemap", sitemapRouter);

app.use(`/follow-ups`, followUpRouter);
app.use(`/followup-config`, followUpConfigRouter);
app.use(`/template`, templateRouter);
app.use(`/notifications`, notificationRouter);
app.use("/search", searchRouter);
app.use("/payment", paymentRouter);
app.use("/logs", logRouter);
app.use("/broken-links", brokenLinkScannerRoutes);
app.use("/ai-search", aiSearchRouter);
app.use("/flash-deals", flashDealRoutes);
app.use("/admin-notifications", adminNotificationRouter);
app.use("/website-audit", websiteAuditRouter);
app.use("/contact-us", contactUsRouter);
app.use("/email-octopus", emailOctopusRouter);
// app.use("/gbp-tracker", gbpTrackerRoutes);

// Silence disabled socket.io client polling/connection requests
app.use((req, res, next) => {
  if (req.query.EIO || req.path.startsWith("/socket.io")) {
    return res.status(204).end();
  }
  next();
});

// catch 404 and forward to error handler
app.use(function (req, res, next) {
  next(createError(404));
});

// error handler
app.use(errorHandlerMiddleware);

app.use(function (err, req, res, next) {
  // set locals, only providing error in development
  res.locals.message = err.message;
  res.locals.error = req.app.get("env") === "development" ? err : {};
  // Log error with Winston
  logger.error(
    `${err.status || 500} - ${err.message} - ${req.originalUrl} - ${
      req.method
    } - ${req.ip}`,
  );

  // render the error page
  res.status(err.status || 500);
  res.render("error");
});

export default app;
