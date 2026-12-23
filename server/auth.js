import jwt from "jsonwebtoken";
import { db } from "./db.js";

const secret = process.env.JWT_SECRET;

if (!secret) {
  throw new Error("JWT_SECRET is required. Add it to your .env file.");
}

if (!process.env.JWT_SECRET && process.env.NODE_ENV === "production") {
  console.warn("[auth] WARNING: JWT_SECRET is not set in production environment.");
}

export function safeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
  };
}

export function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, role: user.role },
    secret,
    { expiresIn: "7d" }
  );
}

export function extractBearer(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

export function auth(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return res.status(401).json({ error: "Authentication required. Provide a Bearer token." });
  }
  try {
    const payload = jwt.verify(token, secret);
    const row = db.prepare("SELECT id, name, email, role FROM users WHERE id = ?").get(payload.id);
    if (!row) {
      return res.status(401).json({ error: "User account no longer exists." });
    }
    req.user = safeUser(row);
    return next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired authentication token." });
  }
}

export function admin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required." });
  }
  if (req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin role required." });
  }
  return next();
}
