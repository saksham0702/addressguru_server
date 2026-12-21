import mongoose from "mongoose";

const flashDealClaimSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    deal: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "FlashDeal",
      required: true,
    },

    // Attached once the user actually has a listing draft in progress.
    listing: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    planType: { type: String, default: "business" },

    startedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },

    status: {
      type: String,
      enum: ["active", "expired", "purchased"],
      default: "active",
    },
    purchasedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// One claim per user + deal + listing (listing is null for countdown deals,
// or specific listing ObjectId for scheduled per-listing campaign deals).
flashDealClaimSchema.index({ user: 1, deal: 1, listing: 1 }, { unique: true });

const FlashDealClaim = mongoose.model("FlashDealClaim", flashDealClaimSchema);

// Drop legacy { user: 1, deal: 1 } unique index if it still exists so scheduled
// deals can be claimed separately for multiple listings owned by the same user.
FlashDealClaim.collection.dropIndex("user_1_deal_1").catch(() => {});

export default FlashDealClaim;
