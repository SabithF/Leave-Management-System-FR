try { require('dotenv').config(); } catch (e) {}
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { sendLeaveNotificationEmail } = require('./notification');

const app = express();
const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET || 'leavecore_super_secret_jwt_key_2026';

// Strict 30-Minute Sliding Idle Timeout & 2-Minute DB Write Throttle
const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const DB_WRITE_THROTTLE_MS = 2 * 60 * 1000; // 2 minutes
const AUTH_COOKIE_NAME = 'leavecore_token';

// In-memory sliding session cache backed by PostgreSQL (Prisma UserSession)
const activeSessions = new Map();

const runSafeDDL = async (sql) => {
  try {
    await prisma.$executeRawUnsafe(sql);
  } catch (err) {
    console.warn('DB DDL initialization notice:', err.message);
  }
};

// Ensure UserSession table & columns exist in PostgreSQL on startup
const ensureSessionTable = async () => {
  await runSafeDDL(`
    CREATE TABLE IF NOT EXISTS "UserSession" (
      "id" TEXT NOT NULL,
      "employeeId" INTEGER NOT NULL,
      "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" TIMESTAMP(3) NOT NULL,
      "revoked" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "UserSession_pkey" PRIMARY KEY ("id")
    );
  `);
  await runSafeDDL(`
    CREATE INDEX IF NOT EXISTS "UserSession_employeeId_idx" ON "UserSession"("employeeId");
  `);
  await runSafeDDL(`
    ALTER TABLE "LeaveRequest"
      ADD COLUMN IF NOT EXISTS "proofRequested" BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "proofStatus" TEXT NOT NULL DEFAULT 'NONE',
      ADD COLUMN IF NOT EXISTS "proofRequestNote" TEXT,
      ADD COLUMN IF NOT EXISTS "proofRequestedBy" TEXT;
  `);
  await runSafeDDL(`
    ALTER TABLE "Employee"
      ADD COLUMN IF NOT EXISTS "shortLeaveResetMonth" TEXT;
  `);
  await runSafeDDL(`
    ALTER TABLE "Employee"
      ADD COLUMN IF NOT EXISTS "supervisorId" INTEGER;
  `);
  await ensureMonthlyShortLeaveResetAll(true);
};

// CORS configuration (compatible with Express 5)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Background-Poll']
}));

// Increased JSON body limit to support supporting evidence attachments (up to 10MB)
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Local timezone configuration (Sri Lanka - UTC+5:30)
const TIMEZONE = 'Asia/Colombo';

const getTodayString = () => {
  // Returns YYYY-MM-DD in Asia/Colombo local time
  return new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
};

const getCurrentMonthString = () => getTodayString().slice(0, 7);

const getCurrentTimeString = () => {
  // Returns actual Asia/Colombo local time (e.g., "03:39 PM")
  return new Date().toLocaleTimeString('en-US', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
};

// Inclusive weekday-only End Date calculator (excludes Saturdays & Sundays)
const calculateEndDate = (startDateStr, days, isShortLeave) => {
  if (!startDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(startDateStr)) return startDateStr || getTodayString();
  if (isShortLeave) return startDateStr;

  const totalDays = Math.max(1, Math.ceil(days));
  const [year, month, day] = startDateStr.split('-').map(Number);
  const current = new Date(Date.UTC(year, month - 1, day));

  while (current.getUTCDay() === 0 || current.getUTCDay() === 6) {
    current.setUTCDate(current.getUTCDate() + 1);
  }

  let remaining = totalDays - 1;
  if (remaining >= 5) {
    const fullWeeks = Math.floor(remaining / 5);
    current.setUTCDate(current.getUTCDate() + fullWeeks * 7);
    remaining = remaining % 5;
  }

  while (remaining > 0) {
    current.setUTCDate(current.getUTCDate() + 1);
    const dow = current.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      remaining -= 1;
    }
  }

  return current.toISOString().split('T')[0];
};

const roundToOneDecimal = (num) => Math.round(num * 10) / 10;
const MAX_ANNUAL_LEAVE = 14;
const MAX_CASUAL_LEAVE = 7;
const MONTHLY_SHORT_LEAVE_LIMIT = 2;

let lastBulkResetMonth = null;

// Automatically resets Short Leaves once at the start of every new calendar month
const ensureMonthlyShortLeaveResetAll = async (force = false) => {
  const currentMonth = getCurrentMonthString();
  if (!force && lastBulkResetMonth === currentMonth) return;

  try {
    const monthPrefix = `${currentMonth}%`;

    await prisma.$executeRaw`
      UPDATE "Employee"
      SET "shortLeavesTaken" = 0, "shortLeaveResetMonth" = ${currentMonth}
      WHERE "shortLeaveResetMonth" IS NOT NULL AND "shortLeaveResetMonth" <> ${currentMonth}
    `;

    await prisma.$executeRaw`
      UPDATE "Employee"
      SET "shortLeavesTaken" = 0, "shortLeaveResetMonth" = ${currentMonth}
      WHERE "shortLeaveResetMonth" IS NULL AND ("attendanceDate" IS NULL OR "attendanceDate" NOT LIKE ${monthPrefix})
    `;

    await prisma.$executeRaw`
      UPDATE "Employee"
      SET "shortLeaveResetMonth" = ${currentMonth}
      WHERE "shortLeaveResetMonth" IS NULL AND "attendanceDate" LIKE ${monthPrefix}
    `;

    lastBulkResetMonth = currentMonth;
  } catch (err) {
    console.warn('Monthly short leave reset notice:', err.message);
  }
};

const dbInitPromise = ensureSessionTable();
app.use(async (req, res, next) => {
  await dbInitPromise;
  next();
});

const monthlyResetTimer = setInterval(() => {
  ensureMonthlyShortLeaveResetAll();
}, 60 * 60 * 1000);
if (monthlyResetTimer.unref) monthlyResetTimer.unref();

const parseEmployeeId = (value) => {
  const trimmed = String(value ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : null;
};

// Generate unique Role-based IDs (e.g. EMP001-42, MGR002-19)
const generateEmployeeId = async (role) => {
  const prefix =
    role === 'ADMIN' ? 'ADM' :
    role === 'HR' ? 'HR' :
    role === 'MANAGER' ? 'MGR' :
    role === 'SUPERVISOR' ? 'SUP' : 'EMP';

  const count = await prisma.employee.count();
  return `${prefix}${String(count + 1).padStart(3, '0')}-${Math.floor(10 + Math.random() * 90)}`;
};

// Daily attendance & monthly short leave reset
const ensureDailyReset = async (emp) => {
  const today = getTodayString();
  const currentMonth = today.slice(0, 7); // 'YYYY-MM'
  const hasPrismaResetField = Object.prototype.hasOwnProperty.call(emp, 'shortLeaveResetMonth');

  let empResetMonth = hasPrismaResetField ? emp.shortLeaveResetMonth : null;
  if (!hasPrismaResetField) {
    try {
      const rows = await prisma.$queryRaw`
        SELECT "shortLeaveResetMonth" FROM "Employee" WHERE "id" = ${emp.id} LIMIT 1
      `;
      empResetMonth = rows?.[0]?.shortLeaveResetMonth || null;
    } catch (err) {
      empResetMonth = null;
    }
  }

  const lastResetMonth = empResetMonth || (emp.attendanceDate ? emp.attendanceDate.slice(0, 7) : null);
  const updateData = {};
  let needsResetMonthStamp = false;

  if (emp.attendanceDate !== today) {
    updateData.attendanceDate = today;
    updateData.presentToday = false;
    updateData.presentTime = null;
  }

  if (lastResetMonth !== currentMonth) {
    updateData.shortLeavesTaken = 0;
    if (hasPrismaResetField) {
      updateData.shortLeaveResetMonth = currentMonth;
    } else {
      needsResetMonthStamp = true;
    }
  } else if (!empResetMonth) {
    if (hasPrismaResetField) {
      updateData.shortLeaveResetMonth = currentMonth;
    } else {
      needsResetMonthStamp = true;
    }
  }

  let result = emp;
  if (Object.keys(updateData).length > 0) {
    result = await prisma.employee.update({
      where: { id: emp.id },
      data: updateData
    });
  }

  if (needsResetMonthStamp) {
    try {
      await prisma.$executeRaw`
        UPDATE "Employee" SET "shortLeaveResetMonth" = ${currentMonth} WHERE "id" = ${emp.id}
      `;
    } catch (err) {
      // Ignore if column unavailable
    }
  }

  if (emp.supervisor !== undefined && result.supervisor === undefined) {
    result.supervisor = emp.supervisor;
  }

  return result;
};

// Creates an Employee row safely even if a cached Prisma Client predates shortLeaveResetMonth
const createEmployeeWithResetMonth = async (data) => {
  try {
    return await prisma.employee.create({
      data,
      include: { supervisor: { select: { id: true, name: true, email: true } } }
    });
  } catch (err) {
    if (String(err.message || '').includes('shortLeaveResetMonth')) {
      const { shortLeaveResetMonth, ...fallbackData } = data;
      const created = await prisma.employee.create({
        data: fallbackData,
        include: { supervisor: { select: { id: true, name: true, email: true } } }
      });
      if (shortLeaveResetMonth) {
        try {
          await prisma.$executeRaw`
            UPDATE "Employee" SET "shortLeaveResetMonth" = ${shortLeaveResetMonth} WHERE "id" = ${created.id}
          `;
        } catch (rawErr) {
          // Ignore if column unavailable
        }
      }
      return created;
    }
    throw err;
  }
};

// Queries all active HR staff emails from PostgreSQL (with env fallback)
const getHrNotificationRecipients = async () => {
  try {
    const hrStaff = await prisma.employee.findMany({
      where: { role: 'HR' },
      select: { email: true, name: true }
    });
    const emails = [...new Set(
      hrStaff
        .map((h) => String(h.email || '').trim().toLowerCase())
        .filter(Boolean)
    )];
    if (emails.length > 0) return emails;
  } catch (err) {
    console.warn('Could not query HR staff emails:', err.message);
  }
  return process.env.HR_NOTIFICATION_EMAIL
    ? [String(process.env.HR_NOTIFICATION_EMAIL).trim()]
    : [];
};

// Health Check Endpoint
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Leave Management System API is live and running' });
});

// ================= SESSION & 30-MIN IDLE TIMEOUT ENGINE =================

const parseCookies = (cookieHeader) => {
  const list = {};
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach((cookie) => {
    const parts = cookie.split('=');
    const key = parts.shift()?.trim();
    if (key) {
      list[key] = decodeURIComponent(parts.join('=').trim());
    }
  });
  return list;
};

const extractToken = (req) => {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token && token !== 'null' && token !== 'undefined') return token;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[AUTH_COOKIE_NAME]) {
    return cookies[AUTH_COOKIE_NAME];
  }
  return null;
};

const getSessionKey = (token, decoded) => {
  if (decoded && decoded.sid) return decoded.sid;
  return crypto.createHash('sha256').update(token).digest('hex');
};

const setAuthCookie = (res, token) => {
  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: IDLE_TIMEOUT_MS,
    path: '/'
  });
};

const clearAuthCookie = (res) => {
  res.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/'
  });
};

const createTrackedSession = async (user, res) => {
  const sessionId = crypto.randomUUID();
  const now = Date.now();
  const token = jwt.sign(
    { id: user.id, email: user.email, role: user.role, dept: user.dept, name: user.name, sid: sessionId },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  const sessionState = {
    id: sessionId,
    employeeId: user.id,
    lastActiveAt: now,
    lastDbSyncAt: now,
    revoked: false
  };
  activeSessions.set(sessionId, sessionState);

  try {
    await prisma.userSession.create({
      data: {
        id: sessionId,
        employeeId: user.id,
        lastActiveAt: new Date(now),
        expiresAt: new Date(now + IDLE_TIMEOUT_MS),
        revoked: false
      }
    });
  } catch (err) {
    console.warn('Could not persist session to DB:', err.message);
  }

  setAuthCookie(res, token);
  return { token, sessionId, lastActiveAt: now };
};

// Middleware: Enforces 30-minute server-side sliding inactivity timeout
const requireActiveSession = async (req, res, next) => {
  const token = extractToken(req);
  if (!token) {
    clearAuthCookie(res);
    return res.status(401).json({
      code: 'UNAUTHORIZED',
      message: 'Authentication required. Please sign in.',
      error: 'Authentication required. Please sign in.'
    });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    clearAuthCookie(res);
    return res.status(401).json({
      code: 'SESSION_IDLE_EXPIRED',
      message: 'Session expired due to 30 minutes of inactivity',
      error: 'Session expired due to 30 minutes of inactivity'
    });
  }

  const now = Date.now();
  const sessionKey = getSessionKey(token, decoded);
  let session = activeSessions.get(sessionKey);

  // Hydrate from PostgreSQL if not in memory (e.g., after server restart)
  if (!session) {
    try {
      const dbSession = await prisma.userSession.findUnique({ where: { id: sessionKey } });
      if (dbSession) {
        session = {
          id: dbSession.id,
          employeeId: dbSession.employeeId,
          lastActiveAt: new Date(dbSession.lastActiveAt).getTime(),
          lastDbSyncAt: new Date(dbSession.lastActiveAt).getTime(),
          revoked: Boolean(dbSession.revoked)
        };
        activeSessions.set(sessionKey, session);
      } else if (!decoded.sid) {
        // Legacy token without sid: initialize sliding session if still valid
        const decodedEmpId = parseEmployeeId(decoded.id);
        session = {
          id: sessionKey,
          employeeId: decodedEmpId ?? decoded.id,
          lastActiveAt: now,
          lastDbSyncAt: now,
          revoked: false
        };
        activeSessions.set(sessionKey, session);
        if (decodedEmpId !== null) {
          prisma.userSession.create({
            data: {
              id: sessionKey,
              employeeId: decodedEmpId,
              lastActiveAt: new Date(now),
              expiresAt: new Date(now + IDLE_TIMEOUT_MS),
              revoked: false
            }
          }).catch(() => {});
        }
      } else {
        clearAuthCookie(res);
        return res.status(401).json({
          code: 'SESSION_IDLE_EXPIRED',
          message: 'Session expired due to 30 minutes of inactivity',
          error: 'Session expired due to 30 minutes of inactivity'
        });
      }
    } catch (err) {
      session = {
        id: sessionKey,
        employeeId: decoded.id,
        lastActiveAt: now,
        lastDbSyncAt: now,
        revoked: false
      };
      activeSessions.set(sessionKey, session);
    }
  }

  if (session.revoked) {
    clearAuthCookie(res);
    return res.status(401).json({
      code: 'SESSION_IDLE_EXPIRED',
      message: 'Session expired due to 30 minutes of inactivity',
      error: 'Session expired due to 30 minutes of inactivity'
    });
  }

  const idleDurationMs = now - session.lastActiveAt;
  if (idleDurationMs > IDLE_TIMEOUT_MS) {
    session.revoked = true;
    activeSessions.set(sessionKey, session);
    prisma.userSession.updateMany({
      where: { id: sessionKey },
      data: { revoked: true }
    }).catch(() => {});
    clearAuthCookie(res);
    return res.status(401).json({
      code: 'SESSION_IDLE_EXPIRED',
      message: 'Session expired due to 30 minutes of inactivity',
      error: 'Session expired due to 30 minutes of inactivity'
    });
  }

  // Exclude automated background polling from resetting lastActiveAt
  const isBackgroundPoll =
    String(req.headers['x-background-poll'] || '').toLowerCase() === 'true' ||
    String(req.query?.backgroundPoll || '').toLowerCase() === 'true';

  if (!isBackgroundPoll) {
    session.lastActiveAt = now;
    setAuthCookie(res, token);

    // Throttle database writes to at most once every 2 minutes
    if (now - session.lastDbSyncAt >= DB_WRITE_THROTTLE_MS) {
      session.lastDbSyncAt = now;
      prisma.userSession.updateMany({
        where: { id: sessionKey },
        data: {
          lastActiveAt: new Date(now),
          expiresAt: new Date(now + IDLE_TIMEOUT_MS)
        }
      }).catch(() => {});
    }
  }

  req.user = decoded;
  req.session = session;
  next();
};

// ================= AUTHENTICATION ROUTES =================

// 1. Register a Management User (Employees cannot self-register)
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password, role, dept, allowedAnnual, allowedCasual } = req.body;

  if (!name || !email || !password || !role || !dept) {
    return res.status(400).json({ error: 'All fields (Name, Email, Password, Role, Department) are required.' });
  }

  if (role === 'EMPLOYEE') {
    return res.status(403).json({
      error: 'Employees cannot self-register. Please ask your Supervisor, Department Manager, or HR to create your credentials.'
    });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();
    const existingEmail = await prisma.employee.findUnique({ where: { email: cleanEmail } });
    if (existingEmail) {
      return res.status(400).json({ error: 'An account with this email already exists.' });
    }

    // Rule: Each department can only have 1 Manager
    if (role === 'MANAGER') {
      const existingManager = await prisma.employee.findFirst({
        where: { dept, role: 'MANAGER' }
      });
      if (existingManager) {
        return res.status(400).json({
          error: `The ${dept} department already has a Manager (${existingManager.name}). Only 1 Manager is allowed per department.`
        });
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const rawAnnual = parseFloat(allowedAnnual ?? MAX_ANNUAL_LEAVE);
    const rawCasual = parseFloat(allowedCasual ?? MAX_CASUAL_LEAVE);

    if (!isNaN(rawAnnual) && rawAnnual > MAX_ANNUAL_LEAVE) {
      return res.status(400).json({ error: `Allowed Annual Leave cannot exceed ${MAX_ANNUAL_LEAVE} days.` });
    }
    if (!isNaN(rawCasual) && rawCasual > MAX_CASUAL_LEAVE) {
      return res.status(400).json({ error: `Allowed Casual Leave cannot exceed ${MAX_CASUAL_LEAVE} days.` });
    }

    const annual = Math.min(MAX_ANNUAL_LEAVE, Math.max(0, roundToOneDecimal(isNaN(rawAnnual) ? MAX_ANNUAL_LEAVE : rawAnnual)));
    const casual = Math.min(MAX_CASUAL_LEAVE, Math.max(0, roundToOneDecimal(isNaN(rawCasual) ? MAX_CASUAL_LEAVE : rawCasual)));

    const newUser = await createEmployeeWithResetMonth({
      name: name.trim(),
      email: cleanEmail,
      password: hashedPassword,
      role,
      dept,
      allowedAnnual: annual,
      remainingAnnual: annual,
      allowedCasual: casual,
      remainingCasual: casual,
      shortLeavesTaken: 0,
      shortLeaveResetMonth: getCurrentMonthString(),
      attendanceDate: getTodayString()
    });

    const { token, lastActiveAt } = await createTrackedSession(newUser, res);

    const { password: _, ...userSafe } = newUser;
    res.status(201).json({ token, user: userSafe, lastActiveAt, idleTimeoutMs: IDLE_TIMEOUT_MS });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: 'Registration failed: ' + error.message });
  }
});

// 2. Login User (Supports Email or Employee ID)
app.post('/api/auth/login', async (req, res) => {
  const { identifier, password } = req.body;
  if (!identifier || !password) {
    return res.status(400).json({ error: 'Please enter both Email/ID and Password.' });
  }

  try {
    const cleanIdentifier = identifier.trim();
    const numericId = parseEmployeeId(cleanIdentifier);
    const orFilters = [{ email: cleanIdentifier.toLowerCase() }];
    if (numericId !== null) {
      orFilters.push({ id: numericId });
    }

    const user = await prisma.employee.findFirst({
      where: {
        OR: orFilters
      }
    });

    if (!user) {
      return res.status(401).json({ error: 'Account not found. Please check your credentials.' });
    }

    if (!user.password || typeof user.password !== 'string') {
      return res.status(401).json({ error: 'Invalid password.' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid password.' });
    }

    const syncedUser = await ensureDailyReset(user);
    const { token, lastActiveAt } = await createTrackedSession(syncedUser, res);

    const { password: _, ...userSafe } = syncedUser;
    res.json({ token, user: userSafe, lastActiveAt, idleTimeoutMs: IDLE_TIMEOUT_MS });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Server error during login.' });
  }
});

// 2b. Session Keep-Alive Heartbeat (Protected)
app.post('/api/auth/heartbeat', requireActiveSession, async (req, res) => {
  const now = Date.now();
  if (req.session) {
    req.session.lastActiveAt = now;
  }
  res.json({
    status: 'ok',
    lastActiveAt: now,
    expiresAt: now + IDLE_TIMEOUT_MS
  });
});

// 2c. Logout & Session Revocation
app.post('/api/auth/logout', async (req, res) => {
  const token = extractToken(req);
  if (token) {
    try {
      const decoded = jwt.decode(token);
      const sessionKey = getSessionKey(token, decoded);
      const existing = activeSessions.get(sessionKey);
      if (existing) {
        existing.revoked = true;
        activeSessions.set(sessionKey, existing);
      } else {
        activeSessions.set(sessionKey, {
          id: sessionKey,
          employeeId: decoded?.id || 'unknown',
          lastActiveAt: 0,
          lastDbSyncAt: 0,
          revoked: true
        });
      }
      await prisma.userSession.updateMany({
        where: { id: sessionKey },
        data: { revoked: true }
      }).catch(() => {});
    } catch (err) {
      // Ignore decode error on logout
    }
  }
  clearAuthCookie(res);
  res.json({ status: 'ok', message: 'Logged out successfully' });
});

// 2d. Update Logged-in User's Own Credentials (Name, Email, Password)
app.patch('/api/auth/credentials', requireActiveSession, async (req, res) => {
  const { currentPassword, name, email, newPassword } = req.body;

  if (!currentPassword) {
    return res.status(400).json({ error: 'Current password is required to update your credentials.' });
  }

  try {
    const userId = parseEmployeeId(req.user.id);
    if (userId === null) {
      return res.status(400).json({ error: 'Invalid user ID.' });
    }

    const user = await prisma.employee.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }

    const updateData = {};

    if (name !== undefined) {
      const trimmedName = String(name).trim();
      if (!trimmedName) {
        return res.status(400).json({ error: 'Full name cannot be empty.' });
      }
      if (trimmedName !== user.name) {
        updateData.name = trimmedName;
      }
    }

    if (email !== undefined) {
      const cleanEmail = String(email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (cleanEmail !== user.email) {
        const existingEmail = await prisma.employee.findUnique({ where: { email: cleanEmail } });
        if (existingEmail && existingEmail.id !== user.id) {
          return res.status(400).json({ error: 'An account with this email already exists.' });
        }
        updateData.email = cleanEmail;
      }
    }

    if (newPassword !== undefined && String(newPassword).length > 0) {
      if (String(newPassword).length < 4) {
        return res.status(400).json({ error: 'New password must be at least 4 characters long.' });
      }
      updateData.password = await bcrypt.hash(String(newPassword), 10);
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: 'No changes detected. Update your name, email, or password to save.' });
    }

    const updatedUser = await prisma.employee.update({
      where: { id: user.id },
      data: updateData
    });

    const sid = req.session?.id || req.user?.sid || crypto.randomUUID();
    const refreshedToken = jwt.sign(
      {
        id: updatedUser.id,
        email: updatedUser.email,
        role: updatedUser.role,
        dept: updatedUser.dept,
        name: updatedUser.name,
        sid
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    setAuthCookie(res, refreshedToken);

    const { password: _, ...userSafe } = updatedUser;
    res.json({
      token: refreshedToken,
      user: userSafe,
      message: 'Account credentials updated successfully.'
    });
  } catch (error) {
    console.error('Update credentials error:', error);
    res.status(500).json({ error: 'Failed to update credentials: ' + error.message });
  }
});

// ================= EMPLOYEE & HIERARCHY ROUTES =================

// 3. Get All Employees (Scoped by Role + Includes Assigned Supervisor)
app.get('/api/employees', requireActiveSession, async (req, res) => {
  try {
    const actingId = parseEmployeeId(req.user?.id);
    const role = req.user?.role;
    const dept = req.user?.dept;

    let whereClause = {};
    if (['ADMIN', 'HR'].includes(role)) {
      whereClause = {};
    } else if (role === 'MANAGER') {
      whereClause = { dept };
    } else if (role === 'SUPERVISOR' && actingId !== null) {
      whereClause = {
        OR: [
          { id: actingId },
          { supervisorId: actingId, dept }
        ]
      };
    } else if (actingId !== null) {
      whereClause = { id: actingId };
    }

    let employees = await prisma.employee.findMany({
      where: whereClause,
      include: {
        supervisor: {
          select: { id: true, name: true, email: true }
        }
      },
      orderBy: { name: 'asc' }
    });
    employees = await Promise.all(employees.map(ensureDailyReset));
    const sanitized = employees.map(({ password, ...u }) => u);
    res.json(sanitized);
  } catch (error) {
    res.status(500).json({ error: 'Database error' });
  }
});

// 4. Add Staff Credentials (By HR, Managers, Supervisors, or Admin)
app.post('/api/employees', requireActiveSession, async (req, res) => {
  const { name, email, password, role, dept, allowedAnnual, allowedCasual, creatorRole, creatorDept, supervisorId } = req.body;

  if (!name || !email || !password || !role || !dept) {
    return res.status(400).json({ error: 'Name, Email, Password, Role, and Department are required.' });
  }

  const effectiveCreatorRole = req.user?.role || creatorRole;
  const effectiveCreatorDept = req.user?.dept || creatorDept;

  // Enforce hierarchy permissions when adding staff
  if (role === 'ADMIN' && (!req.user || req.user.role !== 'ADMIN')) {
    return res.status(403).json({ error: 'Only Admin is authorized to create Admin accounts.' });
  }
  if (effectiveCreatorRole === 'SUPERVISOR' && (dept !== effectiveCreatorDept || role !== 'EMPLOYEE')) {
    return res.status(403).json({ error: 'Supervisors can only add Employees to their own department.' });
  }
  if (effectiveCreatorRole === 'MANAGER' && (dept !== effectiveCreatorDept || !['SUPERVISOR', 'EMPLOYEE'].includes(role))) {
    return res.status(403).json({ error: 'Managers can only add Supervisors or Employees to their own department.' });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();
    const existing = await prisma.employee.findUnique({ where: { email: cleanEmail } });
    if (existing) {
      return res.status(400).json({ error: 'An employee with this email already exists.' });
    }

    // Rule: Only 1 Manager per department
    if (role === 'MANAGER') {
      const existingManager = await prisma.employee.findFirst({
        where: { dept, role: 'MANAGER' }
      });
      if (existingManager) {
        return res.status(400).json({
          error: `The ${dept} department already has a Manager (${existingManager.name}).`
        });
      }
    }

    // Resolve optional Supervisor assignment (EMPLOYEE -> same-dept SUPERVISOR; SUPERVISOR/MANAGER -> any ADMIN)
    let resolvedSupervisorId = null;
    if (role === 'EMPLOYEE') {
      if (effectiveCreatorRole === 'SUPERVISOR') {
        const supSelfId = parseEmployeeId(req.user?.id);
        if (supSelfId === null) {
          return res.status(400).json({ error: 'Invalid supervisor account ID.' });
        }
        resolvedSupervisorId = supSelfId;
      } else if (supervisorId !== undefined && supervisorId !== null && String(supervisorId).trim() !== '') {
        const parsedSupId = parseEmployeeId(supervisorId);
        if (parsedSupId === null) {
          return res.status(400).json({ error: 'Invalid supervisor ID selected.' });
        }
        const selectedSupervisor = await prisma.employee.findUnique({
          where: { id: parsedSupId },
          select: { id: true, role: true, dept: true }
        });
        if (!selectedSupervisor || selectedSupervisor.role !== 'SUPERVISOR' || selectedSupervisor.dept !== dept) {
          return res.status(400).json({ error: `Selected supervisor must be a SUPERVISOR in the ${dept} department.` });
        }
        resolvedSupervisorId = selectedSupervisor.id;
      }
    } else if (['SUPERVISOR', 'MANAGER'].includes(role)) {
      if (supervisorId !== undefined && supervisorId !== null && String(supervisorId).trim() !== '') {
        if (!['ADMIN', 'HR'].includes(effectiveCreatorRole)) {
          return res.status(403).json({ error: 'Only Admin or HR can assign an Admin to Supervisors or Managers.' });
        }
        const parsedAdminId = parseEmployeeId(supervisorId);
        if (parsedAdminId === null) {
          return res.status(400).json({ error: 'Invalid Admin ID selected.' });
        }
        const selectedAdmin = await prisma.employee.findUnique({
          where: { id: parsedAdminId },
          select: { id: true, role: true }
        });
        if (!selectedAdmin || selectedAdmin.role !== 'ADMIN') {
          return res.status(400).json({ error: 'Supervisors and Managers can only be assigned under an active Admin.' });
        }
        resolvedSupervisorId = selectedAdmin.id;
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const rawAnnual = parseFloat(allowedAnnual ?? MAX_ANNUAL_LEAVE);
    const rawCasual = parseFloat(allowedCasual ?? MAX_CASUAL_LEAVE);

    if (!isNaN(rawAnnual) && rawAnnual > MAX_ANNUAL_LEAVE) {
      return res.status(400).json({ error: `Allowed Annual Leave cannot exceed ${MAX_ANNUAL_LEAVE} days.` });
    }
    if (!isNaN(rawCasual) && rawCasual > MAX_CASUAL_LEAVE) {
      return res.status(400).json({ error: `Allowed Casual Leave cannot exceed ${MAX_CASUAL_LEAVE} days.` });
    }

    const annual = Math.min(MAX_ANNUAL_LEAVE, Math.max(0, roundToOneDecimal(isNaN(rawAnnual) ? MAX_ANNUAL_LEAVE : rawAnnual)));
    const casual = Math.min(MAX_CASUAL_LEAVE, Math.max(0, roundToOneDecimal(isNaN(rawCasual) ? MAX_CASUAL_LEAVE : rawCasual)));

    const newEmp = await createEmployeeWithResetMonth({
      name: name.trim(),
      email: cleanEmail,
      password: hashedPassword,
      role,
      dept,
      supervisorId: resolvedSupervisorId,
      allowedAnnual: annual,
      remainingAnnual: annual,
      allowedCasual: casual,
      remainingCasual: casual,
      shortLeavesTaken: 0,
      shortLeaveResetMonth: getCurrentMonthString(),
      attendanceDate: getTodayString()
    });

    const { password: _, ...empSafe } = newEmp;
    res.status(201).json(empSafe);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create employee: ' + error.message });
  }
});

// 4b. ADMIN, HR & DEPT MANAGER: Assign or Reassign Employee's Supervisor
app.patch('/api/employees/:id/supervisor', requireActiveSession, async (req, res) => {
  const empId = parseEmployeeId(req.params.id);
  const { supervisorId } = req.body;

  if (!req.user || !['ADMIN', 'HR', 'MANAGER'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Only Admin, HR, or Department Managers can assign supervisors.' });
  }

  if (empId === null) {
    return res.status(400).json({ error: 'Invalid employee ID.' });
  }

  try {
    const emp = await prisma.employee.findUnique({ where: { id: empId } });
    if (!emp) {
      return res.status(404).json({ error: 'Employee not found.' });
    }

    if (!['EMPLOYEE', 'SUPERVISOR', 'MANAGER'].includes(emp.role)) {
      return res.status(400).json({ error: 'Supervisors can only be assigned to Employee, Supervisor, or Manager accounts.' });
    }

    if (['SUPERVISOR', 'MANAGER'].includes(emp.role)) {
      if (!['ADMIN', 'HR'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Only Admin or HR can assign an Admin to Supervisors or Managers.' });
      }
    } else if (req.user.role === 'MANAGER' && emp.dept !== req.user.dept) {
      return res.status(403).json({ error: 'Department Managers can only assign supervisors within their own department.' });
    }

    let nextSupervisorId = null;
    if (supervisorId !== undefined && supervisorId !== null && String(supervisorId).trim() !== '') {
      const supId = parseEmployeeId(supervisorId);
      if (supId === null) {
        return res.status(400).json({ error: 'Invalid supervisor ID.' });
      }
      const sup = await prisma.employee.findUnique({
        where: { id: supId },
        select: { id: true, role: true, dept: true }
      });

      if (['SUPERVISOR', 'MANAGER'].includes(emp.role)) {
        if (!sup || sup.role !== 'ADMIN') {
          return res.status(400).json({ error: 'Selected user must hold the ADMIN role.' });
        }
      } else if (!sup || sup.role !== 'SUPERVISOR' || sup.dept !== emp.dept) {
        return res.status(400).json({ error: `Supervisor must belong to the ${emp.dept} department and hold the SUPERVISOR role.` });
      }
      nextSupervisorId = sup.id;
    }

    const updated = await prisma.employee.update({
      where: { id: empId },
      data: { supervisorId: nextSupervisorId },
      include: {
        supervisor: {
          select: { id: true, name: true, email: true }
        }
      }
    });

    const { password: _, ...empSafe } = updated;
    res.json(empSafe);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update supervisor assignment: ' + error.message });
  }
});

// 5. HR ONLY: Reduce/Update Remaining Leave Counts (Annual & Casual strictly deduct-only)
app.patch('/api/employees/:id/remaining', requireActiveSession, async (req, res) => {
  const empId = parseEmployeeId(req.params.id);
  const { remainingAnnual, remainingCasual, shortLeavesTaken } = req.body;

  if (!req.user || req.user.role !== 'HR') {
    return res.status(403).json({ error: 'Only HR is authorized to adjust remaining leave counts.' });
  }

  if (empId === null) {
    return res.status(400).json({ error: 'Invalid employee ID.' });
  }

  try {
    let emp = await prisma.employee.findUnique({ where: { id: empId } });
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    emp = await ensureDailyReset(emp);
    const data = {};

    if (remainingAnnual !== undefined) {
      const parsed = parseFloat(remainingAnnual);
      if (isNaN(parsed)) {
        return res.status(400).json({ error: 'Invalid Annual Leave value.' });
      }
      const nextAnnual = roundToOneDecimal(parsed);
      if (nextAnnual > MAX_ANNUAL_LEAVE) {
        return res.status(400).json({ error: `Annual Leave cannot exceed the maximum limit of ${MAX_ANNUAL_LEAVE} days.` });
      }
      if (nextAnnual > emp.remainingAnnual) {
        return res.status(400).json({ error: 'Annual Leave is deduct-only and cannot be increased manually. Use the Reset button to restore balances.' });
      }
      data.remainingAnnual = nextAnnual;
    }

    if (remainingCasual !== undefined) {
      const parsed = parseFloat(remainingCasual);
      if (isNaN(parsed)) {
        return res.status(400).json({ error: 'Invalid Casual Leave value.' });
      }
      const nextCasual = roundToOneDecimal(parsed);
      if (nextCasual > MAX_CASUAL_LEAVE) {
        return res.status(400).json({ error: `Casual Leave cannot exceed the maximum limit of ${MAX_CASUAL_LEAVE} days.` });
      }
      if (nextCasual > emp.remainingCasual) {
        return res.status(400).json({ error: 'Casual Leave is deduct-only and cannot be increased manually. Use the Reset button to restore balances.' });
      }
      data.remainingCasual = nextCasual;
    }

    if (shortLeavesTaken !== undefined) {
      const parsed = parseFloat(shortLeavesTaken);
      if (isNaN(parsed)) {
        return res.status(400).json({ error: 'Invalid Short Leave value.' });
      }
      const nextShort = roundToOneDecimal(parsed);
      if (nextShort < 0 || nextShort > MONTHLY_SHORT_LEAVE_LIMIT) {
        return res.status(400).json({ error: `Short leaves taken must be between 0 and ${MONTHLY_SHORT_LEAVE_LIMIT} per month.` });
      }
      data.shortLeavesTaken = nextShort;
    }

    if (Object.keys(data).length === 0) {
      const { password: _, ...empSafe } = emp;
      return res.json(empSafe);
    }

    const updated = await prisma.employee.update({ where: { id: empId }, data });
    const { password: _, ...empSafe } = updated;
    res.json(empSafe);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update leave balance' });
  }
});

// 6. HR ONLY: Quick Increment Short Leaves (+1, capped at 2/month)
app.post('/api/employees/:id/increment-short-leave', requireActiveSession, async (req, res) => {
  const empId = parseEmployeeId(req.params.id);

  if (!req.user || req.user.role !== 'HR') {
    return res.status(403).json({ error: 'Only HR is authorized to increment short leaves.' });
  }

  if (empId === null) {
    return res.status(400).json({ error: 'Invalid employee ID.' });
  }

  try {
    let emp = await prisma.employee.findUnique({ where: { id: empId } });
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    emp = await ensureDailyReset(emp);
    if (emp.shortLeavesTaken >= MONTHLY_SHORT_LEAVE_LIMIT) {
      return res.status(400).json({ error: `Monthly short leave limit of ${MONTHLY_SHORT_LEAVE_LIMIT} has already been reached for this employee.` });
    }

    const updated = await prisma.employee.update({
      where: { id: empId },
      data: {
        shortLeavesTaken: Math.min(MONTHLY_SHORT_LEAVE_LIMIT, roundToOneDecimal(emp.shortLeavesTaken + 1))
      }
    });
    const { password: _, ...empSafe } = updated;
    res.json(empSafe);
  } catch (error) {
    res.status(500).json({ error: 'Failed to increment short leave' });
  }
});

// 6b. ADMIN & HR: Manual Reset of Annual (14) and Casual (7) Leave Quotas
app.post('/api/employees/:id/reset-leaves', requireActiveSession, async (req, res) => {
  const empId = parseEmployeeId(req.params.id);

  if (!req.user || !['ADMIN', 'HR'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Only Admin or HR is authorized to reset leave balances.' });
  }

  if (empId === null) {
    return res.status(400).json({ error: 'Invalid employee ID.' });
  }

  try {
    let emp = await prisma.employee.findUnique({ where: { id: empId } });
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    emp = await ensureDailyReset(emp);
    const updated = await prisma.employee.update({
      where: { id: empId },
      data: {
        allowedAnnual: MAX_ANNUAL_LEAVE,
        remainingAnnual: MAX_ANNUAL_LEAVE,
        allowedCasual: MAX_CASUAL_LEAVE,
        remainingCasual: MAX_CASUAL_LEAVE
      }
    });
    const { password: _, ...empSafe } = updated;
    res.json(empSafe);
  } catch (error) {
    res.status(500).json({ error: 'Failed to reset leave balances' });
  }
});

// 6c. ADMIN & HR: Delete Employee Record and Dependent Relational Data
app.delete('/api/employees/:id', requireActiveSession, async (req, res) => {
  const empId = parseEmployeeId(req.params.id);

  if (!req.user || !['ADMIN', 'HR'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Only Admin or HR is authorized to delete employee records.' });
  }

  const actingUserId = parseEmployeeId(req.user.id);
  if (empId === null || actingUserId === null) {
    return res.status(400).json({ error: 'Invalid employee ID.' });
  }

  try {
    const actingUser = await prisma.employee.findUnique({
      where: { id: actingUserId },
      select: { id: true, role: true }
    });
    if (!actingUser || !['ADMIN', 'HR'].includes(actingUser.role)) {
      return res.status(403).json({ error: 'Only Admin or HR is authorized to delete employee records.' });
    }

    if (actingUserId === empId) {
      return res.status(400).json({ error: 'You cannot delete your own active account.' });
    }

    const existing = await prisma.employee.findUnique({ where: { id: empId } });
    if (!existing) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    if (actingUser.role === 'HR' && existing.role === 'ADMIN') {
      return res.status(403).json({ error: 'HR is not authorized to delete Admin accounts.' });
    }

    await prisma.$transaction([
      prisma.employee.updateMany({ where: { supervisorId: empId }, data: { supervisorId: null } }),
      prisma.leaveRequest.deleteMany({ where: { employeeId: empId } }),
      prisma.userSession.deleteMany({ where: { employeeId: empId } }),
      prisma.employee.delete({ where: { id: empId } })
    ]);

    for (const [sessionKey, sessionState] of activeSessions.entries()) {
      if (Number(sessionState.employeeId) === empId) {
        activeSessions.delete(sessionKey);
      }
    }

    res.json({
      status: 'ok',
      message: 'Employee deleted successfully.',
      deletedEmployeeId: empId
    });
  } catch (error) {
    console.error('Delete employee error:', error);
    res.status(500).json({ error: 'Failed to delete employee: ' + error.message });
  }
});

// 7. Mark Daily Attendance (Uses actual Asia/Colombo local time)
app.post('/api/employees/:id/attendance', requireActiveSession, async (req, res) => {
  const empId = parseEmployeeId(req.params.id);
  if (empId === null) {
    return res.status(400).json({ error: 'Invalid employee ID.' });
  }

  try {
    let emp = await prisma.employee.findUnique({ where: { id: empId } });
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    emp = await ensureDailyReset(emp);
    if (emp.presentToday) return res.status(400).json({ error: 'Already marked present today' });

    const updated = await prisma.employee.update({
      where: { id: empId },
      data: {
        presentToday: true,
        presentTime: getCurrentTimeString()
      }
    });
    const { password: _, ...empSafe } = updated;
    res.json(empSafe);
  } catch (error) {
    res.status(500).json({ error: 'Failed to log attendance' });
  }
});

// ================= LEAVE REQUEST & APPROVAL ROUTES =================

// 8. Submit Leave Request (Creates PENDING request with Dates + Supporting Evidence & notifies HR)
app.post('/api/employees/:id/leave-request', requireActiveSession, async (req, res) => {
  const empId = parseEmployeeId(req.params.id);
  const { type, days, startDate, endDate, reason, attachmentName, attachmentData } = req.body;
  const requestedAmount = roundToOneDecimal(parseFloat(days));

  if (empId === null) {
    return res.status(400).json({ error: 'Invalid employee ID.' });
  }

  if (isNaN(requestedAmount) || requestedAmount <= 0) {
    return res.status(400).json({ error: 'Requested amount must be at least 0.5.' });
  }

  if (!startDate) {
    return res.status(400).json({ error: 'Please select a leave start date.' });
  }

  try {
    let emp = await prisma.employee.findUnique({ where: { id: empId } });
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    // Validate: Staff can only submit a leave request once per day (Asia/Colombo local day)
    const todayStr = getTodayString();
    const recentEmpRequests = await prisma.leaveRequest.findMany({
      where: { employeeId: emp.id },
      select: { id: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 10
    });

    const alreadyRequestedToday = recentEmpRequests.some((r) => {
      if (!r.createdAt) return false;
      const createdDateStr = new Date(r.createdAt).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
      return createdDateStr === todayStr;
    });

    if (alreadyRequestedToday) {
      return res.status(400).json({
        error: 'Daily limit reached: You have already submitted a leave request today. Staff can only request leave once per day.'
      });
    }

    emp = await ensureDailyReset(emp);
    const selectedType = String(type).toLowerCase();
    const isShort = selectedType.includes('short');

    const computedEndDate = endDate || calculateEndDate(startDate, requestedAmount, isShort);

    let leaveTypeName = 'Annual Leave';
    let currentRemaining = emp.remainingAnnual;
    let exceedsQuota = false;
    let exceededBy = 0;

    if (isShort) {
      leaveTypeName = 'Short Leave';
      currentRemaining = Math.max(0, roundToOneDecimal(MONTHLY_SHORT_LEAVE_LIMIT - emp.shortLeavesTaken));
      if (emp.shortLeavesTaken + requestedAmount > MONTHLY_SHORT_LEAVE_LIMIT) {
        exceedsQuota = true;
        exceededBy = roundToOneDecimal((emp.shortLeavesTaken + requestedAmount) - MONTHLY_SHORT_LEAVE_LIMIT);
      }
    } else if (selectedType.includes('casual')) {
      leaveTypeName = 'Casual Leave';
      currentRemaining = emp.remainingCasual;
      if (requestedAmount > currentRemaining) {
        exceedsQuota = true;
        exceededBy = roundToOneDecimal(requestedAmount - currentRemaining);
      }
    } else {
      leaveTypeName = 'Annual Leave';
      currentRemaining = emp.remainingAnnual;
      if (requestedAmount > currentRemaining) {
        exceedsQuota = true;
        exceededBy = roundToOneDecimal(requestedAmount - currentRemaining);
      }
    }

    // Create Pending Leave Request (HR reduces balance manually)
    const leaveRequest = await prisma.leaveRequest.create({
      data: {
        employeeId: emp.id,
        leaveType: leaveTypeName,
        days: requestedAmount,
        startDate,
        endDate: computedEndDate,
        reason: reason || 'No reason provided',
        attachmentName: attachmentName || null,
        attachmentData: attachmentData || null,
        status: 'PENDING',
        exceedsQuota,
        exceededBy
      }
    });

    // Notify HR via Email for every leave requested (including supporting attachment if any)
    const hrRecipients = await getHrNotificationRecipients();
    const emailResult = await sendLeaveNotificationEmail({
      eventType: 'LEAVE_REQUESTED',
      employee: emp,
      leaveType: leaveTypeName,
      requestedDays: requestedAmount,
      startDate,
      endDate: computedEndDate,
      currentRemaining,
      exceedsQuota,
      exceededBy,
      reason,
      attachmentName,
      attachmentData,
      recipients: hrRecipients
    });

    const { password: _, ...empSafe } = emp;
    return res.status(201).json({
      request: leaveRequest,
      exceeded: exceedsQuota,
      employee: empSafe,
      exceededBy,
      requestedDays: requestedAmount,
      startDate,
      endDate: computedEndDate,
      leaveType: leaveTypeName,
      remaining: currentRemaining,
      reason,
      attachmentName: attachmentName || null,
      emailSent: emailResult.success
    });
  } catch (error) {
    console.error('Leave submission error:', error);
    return res.status(500).json({ error: 'Failed to submit leave request: ' + error.message });
  }
});

// 9. Get All Leave Requests (Scoped by Role + Includes Employee & Supervisor details)
app.get('/api/leave-requests', requireActiveSession, async (req, res) => {
  try {
    await ensureMonthlyShortLeaveResetAll();

    const actingId = parseEmployeeId(req.user?.id);
    const role = req.user?.role;
    const dept = req.user?.dept;

    let whereClause = {};
    if (['ADMIN', 'HR'].includes(role)) {
      whereClause = {};
    } else if (role === 'MANAGER') {
      whereClause = { employee: { dept } };
    } else if (role === 'SUPERVISOR' && actingId !== null) {
      whereClause = {
        OR: [
          { employeeId: actingId },
          { employee: { supervisorId: actingId, dept } }
        ]
      };
    } else if (actingId !== null) {
      whereClause = { employeeId: actingId };
    }

    const requests = await prisma.leaveRequest.findMany({
      where: whereClause,
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            dept: true,
            supervisorId: true,
            supervisor: {
              select: { id: true, name: true, email: true }
            },
            remainingAnnual: true,
            remainingCasual: true,
            shortLeavesTaken: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(requests);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch leave requests' });
  }
});

// 10. Approve or Reject Leave Request (Assigned Supervisors, Department Managers, Admin) & Notify All HR Staff
app.patch('/api/leave-requests/:reqId/status', requireActiveSession, async (req, res) => {
  const { reqId } = req.params;
  const { status, approverName, approverRole, approverDept, approverId } = req.body; // 'APPROVED' | 'REJECTED'

  if (!['APPROVED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  try {
    const leaveReq = await prisma.leaveRequest.findUnique({
      where: { id: parseInt(reqId, 10) },
      include: { employee: true }
    });

    if (!leaveReq) return res.status(404).json({ error: 'Leave request not found' });

    if (leaveReq.status !== 'PENDING') {
      return res.status(400).json({ error: `This leave request has already been ${leaveReq.status.toLowerCase()}.` });
    }

    const actingId = parseEmployeeId(req.user?.id ?? approverId);
    const actingRole = req.user?.role || approverRole;
    const actingName = req.user?.name || approverName;
    const actingDept = req.user?.dept || approverDept;

    // Enforce dual approval authorization (Supervisor for assigned staff OR Department Manager for dept OR Admin)
    if (actingRole === 'MANAGER') {
      if (leaveReq.employee.dept !== actingDept) {
        return res.status(403).json({ error: 'You can only approve/reject leave requests for your own department.' });
      }
    } else if (actingRole === 'SUPERVISOR') {
      if (leaveReq.employee.dept !== actingDept) {
        return res.status(403).json({ error: 'You can only approve/reject leave requests for your own department.' });
      }
      if (leaveReq.employee.role !== 'EMPLOYEE' || Number(leaveReq.employee.supervisorId) !== actingId) {
        return res.status(403).json({ error: 'Supervisors can only approve/reject leave requests from employees assigned to them.' });
      }
    } else if (actingRole !== 'ADMIN') {
      return res.status(403).json({ error: 'Only Assigned Supervisors, Department Managers, or Admin can approve/reject requests.' });
    }

    const updatedReq = await prisma.leaveRequest.update({
      where: { id: parseInt(reqId, 10) },
      data: {
        status,
        approvedBy: `${actingName} (${actingRole})`
      },
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            dept: true,
            supervisorId: true,
            supervisor: {
              select: { id: true, name: true, email: true }
            },
            remainingAnnual: true,
            remainingCasual: true,
            shortLeavesTaken: true
          }
        }
      }
    });

    // Notify all HR staff in DB when approved so HR can manually deduct the employee's remaining balance
    if (status === 'APPROVED') {
      const emp = updatedReq.employee;
      const currentRemaining =
        updatedReq.leaveType === 'Annual Leave' ? emp.remainingAnnual :
        updatedReq.leaveType === 'Casual Leave' ? emp.remainingCasual :
        Math.max(0, MONTHLY_SHORT_LEAVE_LIMIT - emp.shortLeavesTaken);

      const hrRecipients = await getHrNotificationRecipients();

      await sendLeaveNotificationEmail({
        eventType: 'LEAVE_APPROVED',
        employee: emp,
        leaveType: updatedReq.leaveType,
        requestedDays: updatedReq.days,
        startDate: updatedReq.startDate,
        endDate: updatedReq.endDate,
        currentRemaining,
        exceedsQuota: updatedReq.exceedsQuota,
        exceededBy: updatedReq.exceededBy,
        reason: updatedReq.reason,
        attachmentName: updatedReq.attachmentName,
        attachmentData: updatedReq.attachmentData,
        approvedBy: `${actingName} (${actingRole})`,
        recipients: hrRecipients
      });
    }

    res.json(updatedReq);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update leave request status: ' + error.message });
  }
});

// 11. Request Proof / Supporting Evidence (Assigned Supervisors, Department Managers, Admin)
app.patch('/api/leave-requests/:reqId/request-proof', requireActiveSession, async (req, res) => {
  const { reqId } = req.params;
  const { approverName, approverRole, approverDept, approverId, proofRequestNote } = req.body;

  try {
    const leaveReq = await prisma.leaveRequest.findUnique({
      where: { id: parseInt(reqId, 10) },
      include: { employee: true }
    });

    if (!leaveReq) return res.status(404).json({ error: 'Leave request not found' });

    if (leaveReq.status !== 'PENDING') {
      return res.status(400).json({ error: 'Proof can only be requested for pending leave requests.' });
    }

    const actingId = parseEmployeeId(req.user?.id ?? approverId);
    const actingRole = req.user?.role || approverRole;
    const actingName = req.user?.name || approverName;
    const actingDept = req.user?.dept || approverDept;

    // Enforce exact same supervisor assignment & departmental hierarchy
    if (actingRole === 'MANAGER') {
      if (leaveReq.employee.dept !== actingDept) {
        return res.status(403).json({ error: 'You can only request proof for leave requests in your own department.' });
      }
      if (!['SUPERVISOR', 'EMPLOYEE'].includes(leaveReq.employee.role)) {
        return res.status(403).json({ error: 'Managers can only request proof from department Supervisors or Employees.' });
      }
    } else if (actingRole === 'SUPERVISOR') {
      if (leaveReq.employee.dept !== actingDept) {
        return res.status(403).json({ error: 'You can only request proof for leave requests in your own department.' });
      }
      if (leaveReq.employee.role !== 'EMPLOYEE' || Number(leaveReq.employee.supervisorId) !== actingId) {
        return res.status(403).json({ error: 'Supervisors can only request proof from employees assigned to them.' });
      }
    } else if (actingRole !== 'ADMIN') {
      return res.status(403).json({ error: 'Only Assigned Supervisors, Department Managers, or Admin can request proof.' });
    }

    const updatedReq = await prisma.leaveRequest.update({
      where: { id: parseInt(reqId, 10) },
      data: {
        proofRequested: true,
        proofStatus: 'REQUESTED',
        proofRequestNote: proofRequestNote ? String(proofRequestNote).trim() : null,
        proofRequestedBy: `${actingName} (${actingRole})`
      },
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            dept: true,
            supervisorId: true,
            supervisor: {
              select: { id: true, name: true, email: true }
            },
            remainingAnnual: true,
            remainingCasual: true,
            shortLeavesTaken: true
          }
        }
      }
    });

    res.json(updatedReq);
  } catch (error) {
    console.error('Request proof error:', error);
    res.status(500).json({ error: 'Failed to send proof request: ' + error.message });
  }
});

// 12. Upload Proof / Supporting Evidence for an Existing Leave Request (Employee)
app.patch('/api/leave-requests/:reqId/upload-proof', requireActiveSession, async (req, res) => {
  const { reqId } = req.params;
  const { employeeId, attachmentName, attachmentData } = req.body;

  if (!employeeId || !attachmentName || !attachmentData) {
    return res.status(400).json({ error: 'Employee ID, attachment file name, and attachment data are required.' });
  }

  try {
    const leaveReq = await prisma.leaveRequest.findUnique({
      where: { id: parseInt(reqId, 10) },
      include: { employee: true }
    });

    if (!leaveReq) return res.status(404).json({ error: 'Leave request not found' });

    if (leaveReq.employeeId !== parseEmployeeId(employeeId)) {
      return res.status(403).json({ error: 'You are only authorized to upload proof for your own leave requests.' });
    }

    const updatedReq = await prisma.leaveRequest.update({
      where: { id: parseInt(reqId, 10) },
      data: {
        attachmentName,
        attachmentData,
        proofRequested: false,
        proofStatus: 'SUBMITTED'
      },
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            dept: true,
            supervisorId: true,
            supervisor: {
              select: { id: true, name: true, email: true }
            },
            remainingAnnual: true,
            remainingCasual: true,
            shortLeavesTaken: true
          }
        }
      }
    });

    res.json(updatedReq);
  } catch (error) {
    console.error('Upload proof error:', error);
    res.status(500).json({ error: 'Failed to upload supporting proof: ' + error.message });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Leave Management System API running on port ${PORT}`));