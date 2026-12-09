// models/Complaint.js — a passenger's complaint about the driver of one ride.
// Separate from ratings: a passenger can complain without rating, rate without
// complaining, or do both. Admins review complaints (routes/adminRoutes.js).
const mongoose = require("mongoose");

const CATEGORIES = ["harassment", "unsafe_driving", "route_deviation", "misconduct", "vehicle_issue", "other"];

const ComplaintSchema = new mongoose.Schema(
  {
    ride:      { type: mongoose.Schema.Types.ObjectId, ref: "Ride", required: true, index: true },
    passenger: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    driver:    { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    category:  { type: String, enum: CATEGORIES, required: true },
    description: { type: String, trim: true, required: true, maxlength: 1500 },
    feedback:    { type: String, trim: true, default: "", maxlength: 1000 },
    // passenger = written by her; route_deviation_report = she tapped "Report suspicious route"
    source:    { type: String, enum: ["passenger", "route_deviation_report"], default: "passenger" },
    // Where the car was when a route report was made [lng, lat]
    location:  { type: [Number], default: undefined },
    rideStatusAtSubmission: { type: String, default: "" },
    status:     { type: String, enum: ["pending", "reviewed", "resolved", "dismissed"], default: "pending" },
    adminNotes: { type: String, default: "" },
  },
  { timestamps: true }
);

ComplaintSchema.statics.CATEGORIES = CATEGORIES;

module.exports = mongoose.model("Complaint", ComplaintSchema);
