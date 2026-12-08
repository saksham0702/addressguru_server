// models/propertyListingSchema.js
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

const propertyListingSchema = new mongoose.Schema(
  {
    /* =========================
       BASIC REFERENCES
    ========================== */
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: true,
    },
    subCategory: { type: mongoose.Schema.Types.ObjectId, ref: "SubCategory" },

    soldBy: {
      type: String,
      required: true,
      enum: ["broker", "agency", "owner"],
    },
    cae_number: { type: String, default: null },
    availableFrom: { type: Date, default: null },

    /* =========================
       STEP 1 – PROPERTY INFO
    ========================== */
    title: { type: String, required: true, trim: true },
    description: { type: String, required: true },
    slug: { type: String, unique: true, index: true },

    purpose: {
      type: String,
      enum: ["sale", "rent", "lease"],
      required: true,
    },

    price: {
      amount: { type: Number, default: null },
      currency: { type: String, default: "AED" },
      isNegotiable: { type: Boolean, default: false },
      period: {
        type: String,
        enum: ["monthly", "yearly", "weekly", "one-time"],
        default: "one-time",
      },
    },

    // ── Size ──────────────────────────────────────────────────────────────
    area: {
      size: { type: Number, default: null },
      unit: {
        type: String,
        enum: ["sqft", "sqm"],
        default: "sqft",
      },
    },

    // Dynamic fields per category
    additionalFields: {
      type: [additionalFieldValueSchema],
      default: [],
    },

    paymentModes: [{ type: mongoose.Schema.Types.ObjectId }],

    /* =========================
       STEP 2 – MEDIA
    ========================== */
    images: [String],

    /* =========================
       STEP 3 – CONTACT DETAILS
    ========================== */
    contactPersonName: { type: String },
    email: { type: String, lowercase: true },

    // fixed: was required:true on schema level — city is set in step 3, not step 1
    city: { type: mongoose.Schema.Types.ObjectId, ref: "City" },

    // fixed: all were Number — changed to String
    countryCode: { type: String },
    mobileNumber: { type: String },
    altCountryCode: { type: String },
    alternateMobileNumber: { type: String },

    location: {
      address: { type: String },
      locality: { type: String },
      mapLat: { type: Number },
      mapLng: { type: Number },
    },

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

    /* =========================
       STEP 4 – SEO
    ========================== */
    seo: {
      title: { type: String },
      description: { type: String },
    },

    /* =========================
       STEP 5 – PLAN
    ========================== */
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

    /* =========================
       STATUS & FLOW
    ========================== */
    stepCompleted: { type: Number, default: 1 },
    isVerified: { type: Boolean, default: false },
    isPublished: { type: Boolean, default: false },
    isSold: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },

    leadStatus: {
      type: String,
      enum: ["hot", "warm", "cold", "new"],
      default: "new",
    },
    paymentStatus: {
      type: String,
      enum: ["pending", "paid", "failed"],
      default: "pending",
    },
    adminNote: {
      type: String,
      default: null,
    },
    provider: {
      type: String,
      enum: ["google", "user"],
      default: "user",
    },
    isClaimed: { type: Boolean, default: false },
    claimedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    views: { type: Number, default: 0 },
    calls: { type: Number, default: 0 },
    whatsapp: { type: Number, default: 0 },
    leads: { type: Number, default: 0 },
    cityNameLower: {
      type: String,
      index: true,
      default: "",
    },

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

    /* =========================
       SOFT DELETE
    ========================== */
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// ── Indexes ───────────────────────────────────────────────────────────────────
propertyListingSchema.index({ title: 1, isDeleted: 1 }); // for duplicate check
propertyListingSchema.index({ "price.amount": 1 });
propertyListingSchema.index({ purpose: 1 });
propertyListingSchema.index({ "area.size": 1, "area.unit": 1 });
propertyListingSchema.index({ category: 1, subCategory: 1 });
propertyListingSchema.index({ city: 1 });
propertyListingSchema.index({
  isSold: 1,
  isDeleted: 1,
  isPublished: 1,
  isVerified: 1,
});

export default mongoose.model("PropertyListing", propertyListingSchema);
