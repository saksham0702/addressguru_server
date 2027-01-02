// controllers/jobApplicationController.js
import JobApplication from "../model/jobApplicationSchema.js";
import Job from "../model/jobsListingSchema.js";
import Enquiry from "../model/listingEnquirySchema.js";
import ListingStats from "../model/listingStatsSchema.js";
import User from "../model/userSchema.js";
import { successData, errorData } from "../services/helper.js";
import { sendEnquiryReceivedMail } from "../utils/sendMail.js";
import { parsePhoneWithCountryCode } from "../utils/parsePhone.js";

const isUserAdmin = (user) => {
  if (!user) return false;
  const roles = Array.isArray(user.roles)
    ? user.roles
    : user.role !== undefined && user.role !== null
      ? [user.role]
      : [];
  return roles.some((r) => r === 1 || r === "1" || String(r).toLowerCase() === "admin");
};

const getUserId = (user) => String(user?.id || user?._id || "");

/* ═══════════════════════════════════════════════════════════
   APPLY FOR A JOB
   POST /api/applications/:slug/apply
   • Auth optional (logged-in user OR guest via email)
   • Multipart/form-data  →  resume file (optional)
═══════════════════════════════════════════════════════════ */
export const applyForJob = async (req, res) => {
  try {
    const { slug } = req.params;
    const user = req.user || null; // set by auth middleware (optional)

    // ── 1. Validate job exists and is accepting applications ──
    const job = await Job.findOne({
      slug,
      isDeleted: false,
      isActive: true,
      status: "approved",
    }).lean();

    if (!job) return errorData(res, 404, false, "Job not found or no longer active");

    if (
      job.applicationDeadline &&
      new Date() > new Date(job.applicationDeadline)
    ) {
      return errorData(res, 400, false, "Application deadline has passed");
    }

    // ── 2. Extract body fields ────────────────────────────────
    const {
      fullName,
      email,
      countryCode,
      phone,
      whatsapp,
      coverLetter,
      message,
      skills,
      expectedSalary,
      availableFrom,
      currentJobTitle,
      currentCompany,
      totalExperience,
      portfolioUrl,
      linkedinUrl,
      githubUrl,
      source,
    } = req.body;

    // ── 3. Basic validation ───────────────────────────────────
    if (!fullName || !email) {
      return errorData(res, 400, false, "Full name and email are required");
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return errorData(res, 400, false, "Invalid email address");
    }

    // ── 4. Duplicate check ────────────────────────────────────
    const alreadyApplied = await JobApplication.findOne({
      job: job._id,
      email: email.toLowerCase().trim(),
      isDeleted: false,
    });

    if (alreadyApplied) {
      return errorData(res, 409, false, "You have already applied for this job");
    }

    // ── 5. Resume upload handling ─────────────────────────────
    let resume = { url: null, originalName: null };
    if (req.file) {
      resume = {
        url: req.file.path,               // multer sets path (local or cloud URL)
        originalName: req.file.originalname,
      };
    }

    // ── 6. Parse phone & country code accurately ──────────────
    const {
      countryCode: resolvedCountryCode,
      nationalDigits,
      fullPhone,
    } = parsePhoneWithCountryCode(phone, countryCode);

    const effectiveCoverLetter = coverLetter || message || null;

    // ── 7. Create application ─────────────────────────────────
    const application = await JobApplication.create({
      job: job._id,
      applicant: user?.id || user?._id || null,
      fullName: fullName.trim(),
      email: email.toLowerCase().trim(),
      countryCode: resolvedCountryCode,
      phone: fullPhone || phone || null,
      whatsapp: whatsapp || null,
      coverLetter: effectiveCoverLetter,
      expectedSalary: expectedSalary || null,
      availableFrom: availableFrom || null,
      currentJobTitle: currentJobTitle || null,
      currentCompany: currentCompany || null,
      totalExperience: totalExperience || null,
      portfolioUrl: portfolioUrl || null,
      linkedinUrl: linkedinUrl || null,
      githubUrl: githubUrl || null,
      resume,
      source: source || "website",
      status: "pending",
    });

    // ── 8. Increment job application counter ──────────────────
    await Job.findByIdAndUpdate(job._id, { $inc: { applications: 1 } });

    // ── 9. Create Enquiry record so it appears in Admin Leads & Dashboard ──
    try {
      const numericPhone = nationalDigits ? parseInt(nationalDigits, 10) : 0;

      const leadMessage = [
        `Job Application for: ${job.title}`,
        currentJobTitle ? `Current Title: ${currentJobTitle}` : null,
        totalExperience ? `Experience: ${totalExperience}` : null,
        skills ? `Skills: ${skills}` : null,
        expectedSalary ? `Expected Salary: ${expectedSalary}` : null,
        effectiveCoverLetter ? `Cover Letter: ${effectiveCoverLetter}` : null,
        resume?.url ? `Resume: ${resume.url}` : null,
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1000);

      await Enquiry.create({
        listingId: job._id,
        listingModel: "Job",
        listingSlug: job.slug,
        listingOwner: job.createdBy || null,
        fullName: fullName.trim().slice(0, 100),
        email: email.toLowerCase().trim(),
        countryCode: resolvedCountryCode,
        mobileNumber: Number.isFinite(numericPhone) ? numericPhone : 0,
        message: leadMessage,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      await ListingStats.create({
        listingId: job._id,
        listingModel: "Job",
        type: "lead",
        userId: user?.id || null,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      if (job.createdBy) {
        await User.findByIdAndUpdate(job.createdBy, {
          $inc: { statistics_totalLeads: 1 },
        });
      }

      // ── Send lead notification mail to job poster ──
      try {
        const owner = job.createdBy
          ? await User.findById(job.createdBy).select("email name").lean()
          : null;
        const ownerEmail = job.contact?.email || job.email || owner?.email;
        const ownerName = job.contactPersonName || owner?.name || "Job Poster";
        if (ownerEmail) {
          await sendEnquiryReceivedMail(
            ownerEmail,
            ownerName,
            job.title || "Job Listing",
            job.slug,
            {
              fullName: fullName.trim(),
              message: coverLetter
                ? `Cover Letter: ${coverLetter}`
                : `New application received for ${job.title}`,
            },
            !!job.createdBy
          );
          console.log(`✅ Job application lead email sent to owner: ${ownerEmail}`);
        }
      } catch (mailErr) {
        console.warn("Job application lead email failed:", mailErr.message);
      }
    } catch (leadErr) {
      console.warn("Failed to create Enquiry record for job application:", leadErr);
    }

    return successData(res, 201, true, "Application submitted successfully", {
      applicationId: application._id,
      status: application.status,
    });
  } catch (error) {
    if (error.code === 11000) {
      return errorData(res, 409, false, "You have already applied for this job");
    }
    console.warn("Apply job error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   GET ALL APPLICATIONS FOR A JOB  (Admin / Job Owner)
   GET /api/applications/:slug
   Query: page, limit, status, search (applicant name/email)
═══════════════════════════════════════════════════════════ */
export const getApplicationsByJob = async (req, res) => {
  try {
    const { slug } = req.params;
    const user = req.user;

    // Find the job
    const job = await Job.findOne({ slug, isDeleted: false }).lean();
    if (!job) return errorData(res, 404, false, "Job not found");

    // Only owner or admin can view applications
    if (
      String(job.createdBy || "") !== getUserId(user) &&
      !isUserAdmin(user)
    ) {
      return errorData(res, 403, false, "Unauthorized");
    }

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 100));
    const skip = (page - 1) * limit;

    const filter = { job: job._id, isDeleted: false };

    if (req.query.status) filter.status = req.query.status;

    if (req.query.search) {
      const regex = { $regex: req.query.search, $options: "i" };
      filter.$or = [{ fullName: regex }, { email: regex }];
    }

    const [applications, total] = await Promise.all([
      JobApplication.find(filter)
        .select("-adminNote -__v")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      JobApplication.countDocuments(filter),
    ]);

    return successData(res, 200, true, "Applications fetched successfully", {
      applications,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.warn("Get applications error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   GET ALL APPLICATIONS (Admin only)
   GET /api/applications/all
   Query: page, limit, status, search (applicant name/email)
═══════════════════════════════════════════════════════════ */
export const getAllApplications = async (req, res) => {
  try {
    const user = req.user;

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 50));
    const skip = (page - 1) * limit;

    const filter = { isDeleted: false };

    // ── 1. Owner Filter (Mandatory for non-admins) ─────────────
    // If user is not admin, restrict to their own jobs' applications
    if (!isUserAdmin(user)) {
      const myJobs = await Job.find({ createdBy: getUserId(user), isDeleted: false }).select("_id").lean();
      const jobIds = myJobs.map(j => j._id);
      filter.job = { $in: jobIds };
    } else if (req.query.createdBy) {
      // Admins can optionally filter by a specific creator
      const theirJobs = await Job.find({ createdBy: req.query.createdBy, isDeleted: false }).select("_id").lean();
      const jobIds = theirJobs.map(j => j._id);
      filter.job = { $in: jobIds };
    }

    // ── 2. Category Filter ────────────────────────────────────
    if (req.query.category) {
      const categoryJobs = await Job.find({ category: req.query.category, isDeleted: false }).select("_id").lean();
      const categoryJobIds = categoryJobs.map(j => j._id);
      
      if (filter.job) {
        const existingIds = filter.job.$in.map(id => id.toString());
        const newIds = categoryJobIds.map(id => id.toString());
        const intersection = existingIds.filter(id => newIds.includes(id));
        filter.job = { $in: intersection };
      } else {
        filter.job = { $in: categoryJobIds };
      }
    }

    // ── 3. Basic Filters ──────────────────────────────────────
    if (req.query.status) filter.status = req.query.status;

    if (req.query.search) {
      const regex = { $regex: req.query.search, $options: "i" };
      filter.$or = [{ fullName: regex }, { email: regex }];
    }

    const [applications, total] = await Promise.all([
      JobApplication.find(filter)
        .populate("job", "title category slug company location")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      JobApplication.countDocuments(filter),
    ]);

    return successData(res, 200, true, "All applications fetched successfully", {
      applications,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.warn("Get all applications error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   GET SINGLE APPLICATION  (Admin / Job Owner)
   GET /api/applications/detail/:applicationId
═══════════════════════════════════════════════════════════ */
export const getApplicationById = async (req, res) => {
  try {
    const { applicationId } = req.params;
    const user = req.user;

    const application = await JobApplication.findOne({
      _id: applicationId,
      isDeleted: false,
    })
      .populate("job", "title slug createdBy")
      .lean();

    if (!application) return errorData(res, 404, false, "Application not found");

    // Authorization
    const isOwner = String(application.job?.createdBy || "") === getUserId(user);
    const isAdmin = isUserAdmin(user);
    const isSelf = String(application.applicant || "") === getUserId(user);

    if (!isOwner && !isAdmin && !isSelf) {
      return errorData(res, 403, false, "Unauthorized");
    }

    // Mark as read when owner/admin views
    if ((isOwner || isAdmin) && !application.isRead) {
      await JobApplication.findByIdAndUpdate(applicationId, { isRead: true });
    }

    return successData(res, 200, true, "Application fetched", application);
  } catch (error) {
    console.warn("Get application error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   UPDATE APPLICATION STATUS  (Admin / Job Owner)
   PATCH /api/applications/:applicationId/status
   Body: { status, adminNote? }
═══════════════════════════════════════════════════════════ */
export const updateApplicationStatus = async (req, res) => {
  try {
    const { applicationId } = req.params;
    const { status, adminNote } = req.body;
    const user = req.user;

    const VALID_STATUSES = [
      "pending", "reviewing", "shortlisted",
      "interview", "offered", "hired", "rejected", "withdrawn",
    ];

    if (!status || !VALID_STATUSES.includes(status)) {
      return errorData(
        res, 400, false,
        `Invalid status. Must be one of: ${VALID_STATUSES.join(", ")}`
      );
    }

    const application = await JobApplication.findOne({
      _id: applicationId,
      isDeleted: false,
    }).populate("job", "createdBy");

    if (!application) return errorData(res, 404, false, "Application not found");

    const isOwner = String(application.job?.createdBy || "") === getUserId(user);
    const isAdmin = isUserAdmin(user);

    if (!isOwner && !isAdmin) {
      return errorData(res, 403, false, "Unauthorized");
    }

    application.status = status;
    if (adminNote !== undefined) application.adminNote = adminNote;

    await application.save();

    return successData(res, 200, true, "Application status updated", {
      applicationId: application._id,
      status: application.status,
    });
  } catch (error) {
    console.warn("Update status error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   WITHDRAW APPLICATION  (Applicant only)
   PATCH /api/applications/:applicationId/withdraw
═══════════════════════════════════════════════════════════ */
export const withdrawApplication = async (req, res) => {
  try {
    const { applicationId } = req.params;
    const user = req.user;

    const application = await JobApplication.findOne({
      _id: applicationId,
      isDeleted: false,
    });

    if (!application) return errorData(res, 404, false, "Application not found");

    // Only the applicant can withdraw
    const isSelf = application.applicant?.toString() === user?.id;
    const isEmail = application.email === user?.email;

    if (!isSelf && !isEmail) {
      return errorData(res, 403, false, "Unauthorized");
    }

    if (["hired", "rejected", "withdrawn"].includes(application.status)) {
      return errorData(
        res, 400, false,
        `Cannot withdraw application with status: ${application.status}`
      );
    }

    application.status = "withdrawn";
    await application.save();

    // Decrement job applications counter
    await Job.findByIdAndUpdate(application.job, { $inc: { applications: -1 } });

    return successData(res, 200, true, "Application withdrawn successfully");
  } catch (error) {
    console.warn("Withdraw error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   GET MY APPLICATIONS  (Logged-in user)
   GET /api/applications/my
   Query: page, limit, status
═══════════════════════════════════════════════════════════ */
export const getMyApplications = async (req, res) => {
  try {
    const user = req.user;

    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const filter = {
      $or: [
        { applicant: user.id },
        { email: user.email },
      ],
      isDeleted: false,
    };

    if (req.query.status) filter.status = req.query.status;

    const [applications, total] = await Promise.all([
      JobApplication.find(filter)
        .populate("job", "title slug company location jobType status")
        .select("-adminNote -__v")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      JobApplication.countDocuments(filter),
    ]);

    return successData(res, 200, true, "Your applications", {
      applications,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.warn("My applications error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   SOFT DELETE APPLICATION  (Admin only)
   DELETE /api/applications/:applicationId
═══════════════════════════════════════════════════════════ */
export const deleteApplication = async (req, res) => {
  try {
    const { applicationId } = req.params;
    const user = req.user;

    if (!isUserAdmin(user)) {
      return errorData(res, 403, false, "Admin access required");
    }

    const application = await JobApplication.findOneAndUpdate(
      { _id: applicationId, isDeleted: false },
      { isDeleted: true },
      { new: true },
    );

    if (!application) return errorData(res, 404, false, "Application not found");

    return successData(res, 200, true, "Application deleted");
  } catch (error) {
    console.warn("Delete application error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};


/* ═══════════════════════════════════════════════════════════
   GET APPLICATION STATS FOR A JOB  (Admin / Job Owner)
   GET /api/applications/:slug/stats
═══════════════════════════════════════════════════════════ */
export const getApplicationStats = async (req, res) => {
  try {
    const { slug } = req.params;
    const user = req.user;

    const job = await Job.findOne({ slug, isDeleted: false }).lean();
    if (!job) return errorData(res, 404, false, "Job not found");

    const isOwner = String(job.createdBy || "") === getUserId(user);
    const isAdmin = isUserAdmin(user);

    if (!isOwner && !isAdmin) {
      return errorData(res, 403, false, "Unauthorized");
    }

    const stats = await JobApplication.aggregate([
      { $match: { job: job._id, isDeleted: false } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
        },
      },
    ]);

    // Shape: { total, pending, reviewing, shortlisted, ... }
    const result = { total: 0 };
    stats.forEach(({ _id, count }) => {
      result[_id] = count;
      result.total += count;
    });

    const unread = await JobApplication.countDocuments({
      job: job._id,
      isRead: false,
      isDeleted: false,
    });

    result.unread = unread;

    return successData(res, 200, true, "Application stats", result);
  } catch (error) {
    console.warn("Stats error:", error);
    return errorData(res, 500, false, "Internal server error");
  }
};
