import Blog from "../model/blogsSchema.js";
import slugify from "slugify";
import { successData, errorData } from "../services/helper.js";
import BlogCategory from "../model/blogCategorySchema.js";
import fs from "fs";
import path from "path";
import googleIndexingService from "../services/googleIndexing.service.js";
import { APP_BASE_URL } from "../services/constant.js";
import User from "../model/userSchema.js";

// Helper: delete old image file
const deleteFile = (filePath) => {
  if (!filePath) return;
  const fullPath = path.join(process.cwd(), filePath);
  if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
};
// ✅ Add this helper at the top of your controller file
const normalizePath = (filePath) => {
  if (!filePath) return null;
  return filePath.replace(/\\/g, "/"); // Replace all backslashes with forward slashes
};

export const safeParse = (value) => {
  if (!value) return [];
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value;
  return [];
};

const parseFaqs = (rawFaqs) => {
  const arr = safeParse(rawFaqs);
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => ({
      question: String(item?.question || "").trim(),
      answer: String(item?.answer || "").trim(),
    }))
    .filter((item) => item.question.length > 0 && item.answer.length > 0);
};

// Helper: extract embedded Base64 images from content, write to disk, and replace with server path
export const saveBase64ImagesToDisk = (htmlContent) => {
  if (!htmlContent || typeof htmlContent !== "string") return htmlContent;

  // Clean up any relative ../../ or /admin/ or localhost paths in existing <img> tags
  let cleaned = htmlContent.replace(/<img\b([^>]*?)>/gi, (match, attrs) => {
    return `<img${attrs.replace(/\bsrc=["']([^"']+)["']/i, (m, src) => {
      if (src.startsWith("data:image/")) return m;
      const uploadsMatch = src.match(/uploads\/(.+)$/i);
      if (uploadsMatch) {
        const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(src);
        const hasRelativeOrAdmin = /\.\.\/|\/admin\//i.test(src);
        if (isLocalhost || hasRelativeOrAdmin || !src.startsWith("http")) {
          return `src="/uploads/${uploadsMatch[1]}"`;
        }
      }
      return m;
    })}>`;
  });

  if (!cleaned.includes("data:image/")) return cleaned;

  const base64Regex = /src=["'](data:image\/([a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=]+))["']/g;

  return cleaned.replace(base64Regex, (match, dataUrl, rawExt, base64Data) => {
    try {
      const ext = rawExt.toLowerCase() === "jpeg" ? "jpg" : rawExt.toLowerCase();
      const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
      const fileName = `content-${uniqueSuffix}.${ext}`;

      const now = new Date();
      const year = now.getFullYear();
      const month = now.toLocaleString("default", { month: "long" });
      const day = String(now.getDate()).padStart(2, "0");

      const folderPath = path.join(
        process.cwd(),
        "uploads",
        "blog-content-images",
        `${year}`,
        `${month}`,
        `${day}`,
        "pending",
        "image"
      );
      fs.mkdirSync(folderPath, { recursive: true });

      const filePath = path.join(folderPath, fileName);
      const buffer = Buffer.from(base64Data, "base64");
      fs.writeFileSync(filePath, buffer);

      const relativePath = `/uploads/blog-content-images/${year}/${month}/${day}/pending/image/${fileName}`;
      return `src="${relativePath}"`;
    } catch (e) {
      console.error("Failed to save base64 image to disk:", e);
      return match;
    }
  });
};

// Helper: format blog date for frontend
export const calculateReadingTime = (content) => {
  if (!content || typeof content !== "string") return 1;
  const words = content
    .replace(/<[^>]+>/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 200));
};

const formatBlog = (blog) => {
  const obj = blog.toObject ? blog.toObject() : { ...blog };
  const dateSource = obj.publishedAt || obj.updatedAt || obj.createdAt;
  const readingTime = obj.readingTime || calculateReadingTime(obj.content);
  const formattedDate = dateSource
    ? new Date(dateSource).toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    : null;
  return {
    ...obj,
    readingTime,
    date: formattedDate,
    displayDate: formattedDate,
  };
};

// GET /blogs
export const getBlogs = async (req, res) => {
  try {
    const { page = 1, limit = 15, search, category } = req.query;

    const query = { status: "published" };
    if (search) {
      query.$or = [
        { title: { $regex: search, $options: "i" } },
        { excerpt: { $regex: search, $options: "i" } },
        { tags: { $in: [new RegExp(search, "i")] } },
      ];
    }
    if (category) {
      if (category.match(/^[0-9a-fA-F]{24}$/)) {
        query.category_id = category;
      } else {
        const catObj = await BlogCategory.findOne({ slug: category });
        if (catObj) {
          query.category_id = catObj._id;
        } else {
          query.category_id = category;
        }
      }
    }

    const total = await Blog.countDocuments(query);
    const blogs = await Blog.find(query)
      .select("title slug coverImage content createdAt updatedAt publishedAt category_id readingTime") // ✅ only needed fields
      .populate("category_id", "name") // ✅ only name, drop slug
      .sort({ publishedAt: -1, updatedAt: -1, createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit))
      .lean();

    // ✅ Strip HTML and trim content to 300 chars, format date & reading time
    const trimmedBlogs = blogs.map((blog) => {
      const formatted = formatBlog(blog);
      return {
        ...formatted,
        content:
          blog.content
            ?.replace(/<[^>]+>/g, " ") // remove all HTML tags
            .replace(/\s+/g, " ") // collapse whitespace
            .trim()
            .slice(0, 300) || "", // only first 300 chars
      };
    });

    return successData(res, 200, true, "Blogs fetched successfully", {
      blogs: trimmedBlogs,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    console.error("GET BLOGS ERROR:", error);
    return errorData(res, 500, false, error.message);
  }
};

// GET /blogs/recent
export const getRecentBlogs = async (req, res) => {
  try {
    const { limit = 6 } = req.query;
    const blogs = await Blog.find({ status: "published" })
      .populate("author", "name avatar designation profile_bio socialLinks")
      .populate("category_id", "name slug")
      .sort({ publishedAt: -1 })
      .limit(Number(limit))
      .lean();

    return successData(res, 200, true, "Recent blogs fetched successfully", {
      blogs: blogs.map(formatBlog),
    });
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// GET /blogs/most-viewed
export const getMostViewedBlogs = async (req, res) => {
  try {
    const { limit = 5 } = req.query;
    const blogs = await Blog.find({ status: "published" })
      .populate("author", "name avatar designation profile_bio socialLinks")
      .populate("category_id", "name slug")
      .sort({ views: -1 })
      .limit(Number(limit))
      .lean();

    return successData(
      res,
      200,
      true,
      "Most viewed blogs fetched successfully",
      {
        blogs: blogs.map(formatBlog),
      },
    );
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// GET /blogs/featured
export const getFeaturedBlogs = async (req, res) => {
  try {
    const blogs = await Blog.find({ status: "published", featured: true })
      .populate("author", "name avatar designation profile_bio socialLinks")
      .populate("category_id", "name slug")
      .sort({ publishedAt: -1 })
      .limit(6)
      .lean();

    return successData(res, 200, true, "Featured blogs fetched successfully", {
      blogs: blogs.map(formatBlog),
    });
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// GET /blogs/category/:categoryId
export const getBlogsByCategory = async (req, res) => {
  try {
    const { page = 1, limit = 10 } = req.query;
    const query = { status: "published", category_id: req.params.categoryId };

    const total = await Blog.countDocuments(query);
    const blogs = await Blog.find(query)
      .populate("category_id", "name slug")
      .populate("author", "name avatar designation profile_bio socialLinks")
      .sort({ publishedAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit))
      .lean();

    return successData(
      res,
      200,
      true,
      "Blogs by category fetched successfully",
      {
        blogs: blogs.map(formatBlog),
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          totalPages: Math.ceil(total / Number(limit)),
        },
      },
    );
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// GET /blogs/:slug
export const getBlogBySlug = async (req, res) => {
  try {
    const query = { slug: req.params.slug };

    // Guests can only see published blogs
    // if (!req.user?.id) {
    //   query.status = "published";
    // } else {
    //   const user = await User.findById(req.user.id).select("roles");

    //   const canViewDrafts = user?.roles?.some((role) =>
    //     [1, 2, 3, 4].includes(role),
    //   );

    //   if (!canViewDrafts) {
    //     query.status = "published";
    //   }
    // }

    const blog = await Blog.findOne(query)
      .populate("category_id", "name slug")
      .populate("author", "name avatar designation profile_bio socialLinks email")
      .populate("updatedBy", "name avatar designation profile_bio socialLinks email")
      .populate("relatedPosts", "title slug coverImage publishedAt")
      .lean();

    if (!blog) {
      return errorData(res, 404, false, "Blog not found");
    }

    Blog.findByIdAndUpdate(
      blog._id,
      { $inc: { views: 1 } },
      { timestamps: false }
    ).exec();

    return successData(
      res,
      200,
      true,
      "Blog fetched successfully",
      formatBlog(blog),
    );
  } catch (error) {
    console.error(error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// POST /blogs/admin/blogs
export const createBlog = async (req, res) => {
  try {
    const {
      title,
      content,
      excerpt,
      category_id,
      tags,
      status,
      featured,
      relatedPosts,
      seoTitle,
      seoDescription,
      seoKeywords,
      seoOgImage,
      slug: customSlug,
      faqs,
    } = req.body;

    const userId = req.user?.id || req.user?._id;
    if (!userId) {
      return errorData(res, 401, false, "Unauthorized: user missing");
    }
    if (!title) return errorData(res, 400, false, "Title is required");
    if (!content) return errorData(res, 400, false, "Content is required");

    // Use custom slug if provided, otherwise auto-generate from title
    let slug = customSlug
      ? slugify(customSlug, { lower: true, strict: true })
      : slugify(title, { lower: true, strict: true });
    const existing = await Blog.findOne({ slug });
    if (existing) slug = `${slug}-${Date.now()}`;

    // Images from multer .fields()
    const coverImage =
      req.files && req.files.coverImage && req.files.coverImage[0]
        ? normalizePath(req.files.coverImage[0].path) // ✅ Normalize here
        : null;

    const blog = await Blog.create({
      title,
      slug,
      content: saveBase64ImagesToDisk(content),
      excerpt,
      coverImage,
      category_id,
      tags: safeParse(tags),
      relatedPosts: safeParse(relatedPosts),
      faqs: parseFaqs(faqs),
      status: status || "draft",
      publishedAt: status === "published" ? new Date() : null,
      readingTime: calculateReadingTime(content),
      featured: featured === "true",
      author: userId,
      seo: {
        title: seoTitle,
        description: seoDescription,
        keywords: safeParse(seoKeywords),
        ogImage: seoOgImage || coverImage,
      },
    });

    if (blog.status === "published") {
      googleIndexingService.notify(
        `${APP_BASE_URL}/blogs/${blog.slug}`,
        "URL_UPDATED",
      );
    }

    return successData(res, 201, true, "Blog created successfully", blog);
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// PUT /blogs/admin/blogs/:id
export const updateBlog = async (req, res) => {
  try {
    const blog = await Blog.findById(req.params.id);
    if (!blog) return errorData(res, 404, false, "Blog not found");

    const userId = req.user?.id || req.user?._id;
    if (userId) {
      blog.updatedBy = userId;
    }

    const {
      title,
      content,
      excerpt,
      category_id,
      tags,
      status,
      featured,
      relatedPosts,
      seoTitle,
      seoDescription,
      seoKeywords,
      seoOgImage,
      slug: customSlug,
      faqs,
    } = req.body;

    // New cover image → delete old
    if (req.files?.coverImage?.[0]) {
      deleteFile(blog.coverImage);
      blog.coverImage = normalizePath(req.files.coverImage[0].path); // ✅ Normalize here
    }

    // Update slug: prefer explicit custom slug, else re-slug when title changes
    if (customSlug && customSlug.trim()) {
      const sanitised = slugify(customSlug, { lower: true, strict: true });
      const conflict = await Blog.findOne({
        slug: sanitised,
        _id: { $ne: blog._id },
      });
      blog.slug = conflict ? `${sanitised}-${Date.now()}` : sanitised;
    } else if (title && title !== blog.title) {
      let newSlug = slugify(title, { lower: true, strict: true });
      const conflict = await Blog.findOne({
        slug: newSlug,
        _id: { $ne: blog._id },
      });
      if (conflict) newSlug = `${newSlug}-${Date.now()}`;
      blog.slug = newSlug;
    }

    if (title) blog.title = title;

    if (content !== undefined) {
      blog.content = saveBase64ImagesToDisk(content);
      blog.readingTime = calculateReadingTime(content);
    }
    if (excerpt !== undefined) blog.excerpt = excerpt;
    if (category_id !== undefined) blog.category_id = category_id;
    if (tags !== undefined) blog.tags = safeParse(tags);
    if (status !== undefined) {
      blog.status = status;
      if (status === "published" && !blog.publishedAt) {
        blog.publishedAt = new Date();
      }
    }
    if (featured !== undefined) blog.featured = featured === "true";
    if (relatedPosts !== undefined) blog.relatedPosts = safeParse(relatedPosts);
    if (faqs !== undefined) blog.faqs = parseFaqs(faqs);

    blog.seo = {
      title: seoTitle ?? blog.seo?.title,
      description: seoDescription ?? blog.seo?.description,
      keywords: seoKeywords ? safeParse(seoKeywords) : blog.seo?.keywords,
      ogImage: seoOgImage ?? blog.seo?.ogImage,
    };

    await blog.save();

    if (blog.status === "rejected" && (title || content || excerpt)) {
      blog.status = "draft";
      blog.rejectionReason = null;
    }

    if (blog.status === "published") {
      googleIndexingService.notify(
        `${APP_BASE_URL}/blogs/${blog.slug}`,
        "URL_UPDATED",
      );
    } else {
      // If it was published before but now draft, notify indexing of removal
      googleIndexingService.notify(
        `${APP_BASE_URL}/blogs/${blog.slug}`,
        "URL_DELETED",
      );
    }

    return successData(res, 200, true, "Blog updated successfully", blog);
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// DELETE /blogs/admin/blogs/:id
export const deleteBlog = async (req, res) => {
  try {
    const blog = await Blog.findById(req.params.id);
    if (!blog) return errorData(res, 404, false, "Blog not found");

    deleteFile(blog.coverImage);
    const blogUrl = `${APP_BASE_URL}/blogs/${blog.slug}`;
    await blog.deleteOne();

    googleIndexingService.notify(blogUrl, "URL_DELETED");

    return successData(res, 200, true, "Blog deleted successfully");
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// GET /blogs/admin/blogs
export const adminGetAllBlogs = async (req, res) => {
  try {
    const { page = 1, limit = 10, status, search } = req.query;

    const query = {};
    if (status && status !== "all") query.status = status;
    if (search) query.title = { $regex: search, $options: "i" };

    const searchFilter = search ? { title: { $regex: search, $options: "i" } } : {};

    const [total, blogs, allCount, publishedCount, draftCount, rejectedCount] =
      await Promise.all([
        Blog.countDocuments(query),
        Blog.find(query)
          .select(
            "title slug coverImage status createdAt updatedAt publishedAt category_id author updatedBy rejectionReason readingTime",
          )
          .populate("category_id", "name")
          .populate("author", "name email")
          .populate("updatedBy", "name email")
          .sort({ createdAt: -1 })
          .skip((Number(page) - 1) * Number(limit))
          .limit(Number(limit))
          .lean(),
        Blog.countDocuments(searchFilter),
        Blog.countDocuments({ ...searchFilter, status: "published" }),
        Blog.countDocuments({ ...searchFilter, status: "draft" }),
        Blog.countDocuments({ ...searchFilter, status: "rejected" }),
      ]);

    const formattedBlogs = blogs.map((blog) => {
      const dateSource = blog.publishedAt || blog.updatedAt || blog.createdAt;
      return {
        ...blog,
        displayDate: dateSource
          ? new Date(dateSource).toLocaleDateString("en-GB", {
              day: "2-digit",
              month: "long",
              year: "numeric",
            })
          : null,
      };
    });

    return successData(res, 200, true, "All blogs fetched successfully", {
      blogs: formattedBlogs,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
      statusCounts: {
        all: allCount,
        published: publishedCount,
        draft: draftCount,
        rejected: rejectedCount,
      },
    });
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

//Category

// GET /blogs/categories
export const getCategories = async (req, res) => {
  try {
    const categories = await BlogCategory.find().sort({ name: 1 }).lean();

    const withCounts = await Promise.all(
      categories.map(async (cat) => ({
        ...cat,
        counts: await Blog.countDocuments({
          category_id: cat._id,
          status: "published",
        }),
      })),
    );

    return successData(
      res,
      200,
      true,
      "Categories fetched successfully",
      withCounts,
    );
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// POST /blogs/admin/categories
export const createCategory = async (req, res) => {
  try {
    const { name, description } = req.body;
    if (!name) return errorData(res, 400, false, "Category name is required");

    const slug = slugify(name, { lower: true, strict: true });
    const existing = await BlogCategory.findOne({ slug });
    if (existing) return errorData(res, 400, false, "Category already exists");

    const category = await BlogCategory.create({ name, slug, description });
    return successData(
      res,
      201,
      true,
      "Category created successfully",
      category,
    );
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// PUT /blogs/admin/categories/:id
export const updateCategory = async (req, res) => {
  try {
    const { name, description, status } = req.body;
    const category = await BlogCategory.findById(req.params.id);
    if (!category) return errorData(res, 404, false, "Category not found");

    if (name && name !== category.name) {
      category.slug = slugify(name, { lower: true, strict: true });
      category.name = name;
    }
    if (description !== undefined) category.description = description;
    if (status !== undefined) category.status = status;

    await category.save();
    return successData(
      res,
      200,
      true,
      "Category updated successfully",
      category,
    );
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// DELETE /blogs/admin/categories/:id
export const deleteCategory = async (req, res) => {
  try {
    const category = await BlogCategory.findById(req.params.id);
    if (!category) return errorData(res, 404, false, "Category not found");

    await category.deleteOne();
    return successData(res, 200, true, "Category deleted successfully");
  } catch (error) {
    return errorData(res, 500, false, "Internal server error");
  }
};

// PUT /blogs/admin/review-blog/:id
// PUT /blogs/admin/review-blog/:id
export const reviewBlog = async (req, res) => {
  try {
    const { status, rejectionReason } = req.body;

    if (!["published", "rejected"].includes(status)) {
      return errorData(res, 400, false, "status must be published or rejected");
    }

    const blog = await Blog.findById(req.params.id);
    if (!blog) return errorData(res, 404, false, "Blog not found");

    if (status === "rejected") {
      if (!rejectionReason?.trim()) {
        return errorData(res, 400, false, "Rejection reason is required");
      }
      blog.status = "rejected";
      blog.rejectionReason = rejectionReason.trim();
    } else {
      blog.status = "published";
      blog.rejectionReason = null;
      if (!blog.publishedAt) blog.publishedAt = new Date();
    }

    await blog.save();

    if (blog.status === "published") {
      googleIndexingService.notify(
        `${APP_BASE_URL}/blogs/${blog.slug}`,
        "URL_UPDATED",
      );
    }

    return successData(res, 200, true, `Blog ${status} successfully`, blog);
  } catch (error) {
    console.error(error);
    return errorData(res, 500, false, "Internal server error");
  }
};
// GET /blogs/user/:userId

export const getBlogsByUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { page = 1, limit = 10 } = req.query;

    const query = {
      author: userId,
    };

    const total = await Blog.countDocuments(query);

    const blogs = await Blog.find(query)
      .select(
        "title slug coverImage status createdAt updatedAt publishedAt category_id rejectionReason readingTime",
      )
      .populate("category_id", "name")
      .sort({ createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit))
      .lean();

    const formattedBlogs = blogs.map((blog) => {
      const dateSource = blog.publishedAt || blog.updatedAt || blog.createdAt;
      return {
        ...blog,
        displayDate: dateSource
          ? new Date(dateSource).toLocaleDateString("en-GB", {
              day: "2-digit",
              month: "long",
              year: "numeric",
            })
          : null,
      };
    });

    return successData(res, 200, true, "User blogs fetched successfully", {
      blogs: formattedBlogs,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    console.error(error);
    return errorData(res, 500, false, "Internal server error");
  }
};

// POST /blogs/admin/upload-content-image
export const uploadContentImage = async (req, res) => {
  try {
    if (!req.file) {
      return errorData(res, 400, false, "No image file uploaded");
    }

    const normalized = normalizePath(req.file.path).replace(/^\/+/, "");
    const mediaUrl = `/${normalized}`;

    return successData(res, 200, true, "Content image uploaded successfully", {
      url: mediaUrl,
      filename: req.file.filename,
    });
  } catch (error) {
    console.error("uploadContentImage error:", error);
    return errorData(res, 500, false, "Failed to upload image: " + error.message);
  }
};

