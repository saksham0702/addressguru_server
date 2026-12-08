// ─── models/marketplaceListingSchema.js ──────────────────────────────────────
import mongoose from "mongoose";

const additionalFieldValueSchema = new mongoose.Schema(
  {
    field_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdditionalField",
      required: true,
    },
    field_label: { type: String, required: true },
    field_type: { type: String, required: true },
    value: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { _id: false },
);

const marketplaceListingSchema = new mongoose.Schema(
  {
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: true,
    },
    subCategory: { type: mongoose.Schema.Types.ObjectId, ref: "SubCategory" },

    // ── Step 1 – Product Info ──────────────────────────────────────────────
    title: { type: String, required: true, trim: true },
    description: { type: String, required: true },
    slug: { type: String, unique: true, index: true },
    condition: { type: String, required: true },

    price: {
      amount: { type: Number, default: null },
      currency: { type: String, default: "AED" },
      isNegotiable: { type: Boolean, default: false },
      isFixed: { type: Boolean, default: false },
      isFree: { type: Boolean, default: false },
      priceType: { type: String, default: "amount" },
    },

    // Dynamic fields per category
    additionalFields: {
      type: [additionalFieldValueSchema],
      default: [],
    },

    // ── Step 2 – Media ────────────────────────────────────────────────────
    images: [String],

    // ── Step 3 – Contact & Social Details ────────────────────────────────
    contactPersonName: { type: String },
    email: { type: String, lowercase: true },
    countryCode: { type: String }, // e.g. "+971" — kept as String
    mobileNumber: { type: String }, // String to preserve leading zeros / intl format
    altCountryCode: { type: String }, // fixed: was Number, should be String
    alternateMobileNumber: { type: String }, // fixed: was Number, should be String
    locality: { type: String },
    address: { type: String },
    city: { type: mongoose.Schema.Types.ObjectId, ref: "City" },
    hasWebsite: { type: Boolean, default: null },
    websiteLink: { type: String, default: null },
    videoLink: { type: String, default: null },
    socialLinks: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        facebook: null,
        instagram: null,
        twitter: null,
        linkedin: null,
        youtube: null,
      },
    },

    // ── Step 4 – SEO ──────────────────────────────────────────────────────
    seo: {
      title: { type: String },
      description: { type: String },
    },

    // ── Step 5 – Plan & Publish ───────────────────────────────────────────
    plan: { type: mongoose.Schema.Types.ObjectId, ref: "Plan" },

    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    rejectionReason: {
      type: String,
      default: null,
    },

    // ── Status & Flow ─────────────────────────────────────────────────────
    stepCompleted: { type: Number, default: 1 },
    isVerified: { type: Boolean, default: false },
    isClaimed: { type: Boolean, default: false },
    claimedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    isPublished: { type: Boolean, default: false },
    isSold: { type: Boolean, default: false },
    views: { type: Number, default: 0 },
    calls: { type: Number, default: 0 },
    whatsapp: { type: Number, default: 0 },
    leads: { type: Number, default: 0 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },

    // ── Form Update Tracking (only set when edited/updated via form steps) ─
    formUpdated: {
      at: { type: Date, default: null },
      step: { type: Number, default: null },
      stepLabel: { type: String, default: null },
      updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      role: { type: String, default: null },
    },

    // ── Soft Delete ───────────────────────────────────────────────────────
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// ── Indexes ───────────────────────────────────────────────────────────────────
marketplaceListingSchema.index({ "price.amount": 1 });
marketplaceListingSchema.index({ condition: 1 });
marketplaceListingSchema.index({ category: 1, subCategory: 1 });
marketplaceListingSchema.index({ city: 1 });
marketplaceListingSchema.index({ isSold: 1, isDeleted: 1, isPublished: 1 });

export default mongoose.model("MarketplaceListing", marketplaceListingSchema);
