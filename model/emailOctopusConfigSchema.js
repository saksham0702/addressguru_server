import mongoose from "mongoose";

const emailOctopusConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: "default",
      unique: true,
    },
    apiKey: {
      type: String,
      default: "",
      trim: true,
    },
    listId: {
      type: String,
      default: "",
      trim: true,
    },
    listName: {
      type: String,
      default: "subscribers",
      trim: true,
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    autoSyncOnSignup: {
      type: Boolean,
      default: true,
    },
    lastSyncAt: {
      type: Date,
      default: null,
    },
    lastSyncSummary: {
      total: { type: Number, default: 0 },
      synced: { type: Number, default: 0 },
      alreadySubscribed: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      message: { type: String, default: "" },
    },
  },
  { timestamps: true }
);

const EmailOctopusConfig =
  mongoose.models.EmailOctopusConfig ||
  mongoose.model("EmailOctopusConfig", emailOctopusConfigSchema);

export default EmailOctopusConfig;
