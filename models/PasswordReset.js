const mongoose = require("mongoose");

const passwordResetSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true
    },

    otpHash: {
      type: String,
      required: true
    },

    otpExpires: {
      type: Date,
      required: true
    },

    otpAttempts: {
      type: Number,
      default: 0
    }
  },
  { timestamps: true }
);

passwordResetSchema.index({ otpExpires: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("PasswordReset", passwordResetSchema);