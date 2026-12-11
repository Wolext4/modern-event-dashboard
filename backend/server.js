import "dotenv/config"
import bcrypt from "bcryptjs"
import cors from "cors"
import express from "express"
import jwt from "jsonwebtoken"
import { MongoClient, ObjectId } from "mongodb"

const PORT = Number(process.env.PORT || 8000)
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017"
const MONGODB_DATABASE = process.env.MONGODB_DATABASE || "evanta"
const JWT_SECRET = process.env.JWT_SECRET || "evanta-local-development-secret"

const app = express()
app.use(cors({ origin: true, credentials: true }))
app.use(express.json())

let activeClient = new MongoClient(MONGODB_URI)
try {
  await activeClient.connect()
} catch (atlasError) {
  if (!MONGODB_URI.startsWith("mongodb+srv://")) throw atlasError
  console.warn("MongoDB Atlas unavailable; falling back to local MongoDB.")
  await activeClient.close()
  activeClient = new MongoClient("mongodb://127.0.0.1:27017")
  await activeClient.connect()
}
const db = activeClient.db(MONGODB_DATABASE)
const users = db.collection("users")
const formData = db.collection("form_data")
const submissions = db.collection("form_submissions")

await users.createIndex({ email: 1 }, { unique: true })

async function ensureAdmin() {
  const existing = await users.findOne({ email: "admin@gmail.com" })
  if (!existing) {
    await users.insertOne({
      name: "Admin",
      email: "admin@gmail.com",
      password: await bcrypt.hash("admin", 12),
      theme: "dark",
      created_at: new Date(),
      updated_at: new Date(),
    })
  }
}

await ensureAdmin()

function publicUser(user) {
  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    theme: user.theme || "system",
    profile: user.profile || {},
  }
}

function issueToken(user) {
  return jwt.sign(
    { sub: user._id.toString(), email: user.email },
    JWT_SECRET,
    { expiresIn: "1h" }
  )
}

async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization || ""
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null
  if (!token) {
    return res.status(401).json({ status: 0, message: "Unauthorized" })
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET)
    const user = await users.findOne({ _id: new ObjectId(payload.sub) })
    if (!user) {
      return res.status(401).json({ status: 0, message: "Unauthorized" })
    }
    req.user = user
    return next()
  } catch {
    return res.status(401).json({ status: 0, message: "Unauthorized" })
  }
}

app.get("/up", (_req, res) => res.status(200).send("OK"))

app.post("/api/auth/register", async (req, res) => {
  const { name, email, password, password_confirmation } = req.body
  if (!name || !email || !password) {
    return res.status(422).json({ status: 0, message: "Validation failed", data: ["Name, email and password are required"] })
  }
  if (password.length < 8) {
    return res.status(422).json({ status: 0, message: "Validation failed", data: ["Password must be at least 8 characters"] })
  }
  if (password_confirmation !== undefined && password !== password_confirmation) {
    return res.status(422).json({ status: 0, message: "Validation failed", data: ["Password confirmation does not match"] })
  }

  try {
    const now = new Date()
    const result = await users.insertOne({
      name,
      email: email.toLowerCase(),
      password: await bcrypt.hash(password, 12),
      theme: "dark",
      created_at: now,
      updated_at: now,
    })
    const user = await users.findOne({ _id: result.insertedId })
    await formData.insertOne({
      user_id: user._id,
      page: "user_status",
      form_key: "is_new_user",
      form_data: { is_new: true },
      is_completed: false,
      last_updated: now,
    })

    return res.status(200).json({
      status: 1,
      message: "User registered successfully",
      data: { user: publicUser(user), token: issueToken(user) },
    })
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(422).json({ status: 0, message: "Validation failed", data: ["Email has already been taken"] })
    }
    console.error(error)
    return res.status(500).json({ status: 0, message: "Registration failed" })
  }
})

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body
  if (!email || !password) {
    return res.status(422).json({ status: 0, message: "Validation failed", data: ["Email and password are required"] })
  }

  const user = await users.findOne({ email: email.toLowerCase() })
  if (!user || !(await bcrypt.compare(password, user.password))) {
    return res.status(401).json({ status: 0, message: "Invalid credentials" })
  }

  return res.json({
    status: 1,
    message: "Login successful",
    data: { user: publicUser(user), token: issueToken(user) },
  })
})

app.post("/api/auth/logout", authenticate, (_req, res) => {
  res.json({ status: 1, message: "Logged out successfully" })
})

app.post("/api/logout", authenticate, (_req, res) => {
  res.json({ status: 1, message: "Logged out successfully" })
})

app.get("/api/auth/me", authenticate, (req, res) => {
  res.json({ status: 1, message: "User data retrieved successfully", data: publicUser(req.user) })
})

app.get("/api/user", authenticate, (req, res) => {
  res.json(publicUser(req.user))
})

app.get("/api/user/theme", authenticate, (req, res) => {
  res.json({ status: 1, message: "Theme retrieved successfully", data: { theme: req.user.theme || "system" } })
})

app.post("/api/user/theme", authenticate, async (req, res) => {
  if (!["light", "dark", "system"].includes(req.body.theme)) {
    return res.status(422).json({ status: 0, message: "Validation failed", data: ["Invalid theme"] })
  }
  await users.updateOne({ _id: req.user._id }, { $set: { theme: req.body.theme, updated_at: new Date() } })
  res.json({ status: 1, message: "Theme updated successfully", data: { theme: req.body.theme } })
})

app.get("/api/user/profile", authenticate, (req, res) => {
  res.json({
    status: 1,
    message: "Profile retrieved successfully",
    data: req.user.profile || {},
  })
})

app.post("/api/user/profile", authenticate, async (req, res) => {
  const allowedFields = ["name", "email", "phone", "bio", "jobTitle", "company"]
  const profile = Object.fromEntries(
    allowedFields
      .filter((field) => typeof req.body[field] === "string")
      .map((field) => [field, req.body[field]])
  )

  await users.updateOne(
    { _id: req.user._id },
    {
      $set: {
        profile,
        ...(typeof profile.name === "string" ? { name: profile.name } : {}),
        updated_at: new Date(),
      },
    }
  )

  res.json({
    status: 1,
    message: "Profile updated successfully",
    data: profile,
  })
})

app.post("/api/form-data", authenticate, async (req, res) => {
  const { page, form_key, form_data, is_completed } = req.body
  if (!page || !form_key || typeof form_data !== "object") {
    return res.status(422).json({ status: 0, message: "Validation failed" })
  }
  const now = new Date()
  await formData.updateOne(
    { user_id: req.user._id, page, form_key },
    { $set: { form_data, is_completed: Boolean(is_completed), last_updated: now } },
    { upsert: true }
  )
  const record = await formData.findOne({ user_id: req.user._id, page, form_key })
  res.json({
    status: 1,
    message: "Form data saved successfully",
    data: { id: record._id.toString(), last_updated: record.last_updated },
  })
})

app.get("/api/form-data", authenticate, async (req, res) => {
  const { page, form_key } = req.query
  if (!page) {
    return res.status(422).json({ status: 0, message: "Validation failed", data: ["Page is required"] })
  }
  if (form_key) {
    const record = await formData.findOne({ user_id: req.user._id, page: String(page), form_key: String(form_key) })
    return res.json({ status: 1, message: "Form data retrieved successfully", data: record?.form_data || [] })
  }
  const records = await formData.find({ user_id: req.user._id, page: String(page) }).toArray()
  const data = Object.fromEntries(records.map((record) => [record.form_key, record.form_data]))
  res.json({ status: 1, message: "Page form data retrieved successfully", data })
})

app.delete("/api/form-data", authenticate, async (req, res) => {
  const { page, form_key } = req.body
  if (!page || !form_key) {
    return res.status(422).json({ status: 0, message: "Validation failed" })
  }
  const result = await formData.deleteOne({ user_id: req.user._id, page, form_key })
  res.json({ status: 1, message: "Form data deleted successfully", data: { deleted: result.deletedCount > 0 } })
})

app.post("/api/form-submissions", authenticate, async (req, res) => {
  const form_type = req.body.form_type || req.body.formType
  const form_name = req.body.form_name || req.body.formName
  const submitted_data = req.body.submitted_data || req.body.submittedData
  if (!form_type || !form_name || typeof submitted_data !== "object") {
    return res.status(422).json({ status: 0, message: "Validation failed" })
  }
  const record = {
    user_id: req.user._id,
    form_type,
    form_name,
    submitted_data,
    status: "completed",
    ip_address: req.ip,
    user_agent: req.get("user-agent") || "",
    created_at: new Date(),
  }
  const result = await submissions.insertOne(record)
  res.json({ status: 1, message: "Form submission logged successfully", data: { ...record, id: result.insertedId.toString() } })
})

app.get("/api/form-submissions", authenticate, async (req, res) => {
  const records = await submissions.find({ user_id: req.user._id }).sort({ created_at: -1 }).limit(50).toArray()
  res.json({ status: 1, message: "User submissions retrieved successfully", data: records })
})

app.get("/api/form-submissions/type/:formType", authenticate, async (req, res) => {
  const records = await submissions.find({ user_id: req.user._id, form_type: req.params.formType }).sort({ created_at: -1 }).limit(50).toArray()
  res.json({ status: 1, message: "Submissions retrieved successfully", data: records })
})

app.get("/api/form-submissions/summary", authenticate, async (req, res) => {
  const summary = await submissions.aggregate([
    { $match: { user_id: req.user._id } },
    { $group: { _id: "$form_type", count: { $sum: 1 }, latest: { $max: "$created_at" } } },
  ]).toArray()
  res.json({ status: 1, message: "Submission summary retrieved successfully", data: summary })
})

app.get("/api/form-submissions/:id", authenticate, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(404).json({ status: 0, message: "Submission not found" })
  }
  const record = await submissions.findOne({ _id: new ObjectId(req.params.id), user_id: req.user._id })
  if (!record) {
    return res.status(404).json({ status: 0, message: "Submission not found" })
  }
  res.json({ status: 1, message: "Submission retrieved successfully", data: record })
})

app.delete("/api/form-submissions/:id", authenticate, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(404).json({ status: 0, message: "Submission not found" })
  }
  const result = await submissions.deleteOne({ _id: new ObjectId(req.params.id), user_id: req.user._id })
  res.json({ status: 1, message: "Form submission deleted successfully", data: { deleted: result.deletedCount > 0 } })
})

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Evanta API listening on http://127.0.0.1:${PORT}`)
})
