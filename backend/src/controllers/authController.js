import { getSessionTtlMs } from '../services/sessionLifetime.js';
import { recordPasswordFailure, loginLock, loginLockResponse } from '../services/loginLockout.js';
import { securityPolicy, passwordPolicyError, policyUser } from '../services/securityPolicy.js';
import pool from '../config/database.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import dns from 'dns/promises';
import speakeasy from 'speakeasy';
import QRCode from 'qrcode';
import { logActivity } from '../middleware/activityLogger.js';
import { unifiedAuditCte } from '../utils/audit.js';
import { presentAuditRecord } from '../utils/auditPresentation.js';
import { mergeGuestCartIntoUserCart, rotateGuestSession } from './cartController.js';
import { isDatabaseConnectivityError, shouldUseDatabaseReadFallback, supabaseRestFetch, supabaseRestRequest } from '../services/supabaseRest.js';
import { decryptTwoFactorSecret, encryptTwoFactorSecret, generateRecoveryCodes, hashRecoveryCode } from '../services/twoFactorCrypto.js';
import databaseConfig from '../config/databaseConfig.cjs';
import { resolveFrontendOrigin } from '../config/frontend.js';
import { getPhoneVerificationState } from '../utils/phone.js';
import { linkOrCreateOAuthUser } from '../services/oauthAccounts.js';
import { redirectOAuthResult } from '../services/oauthRedirect.js';
import {
  sendPasswordResetEmail,
  sendTransactionalEmail,
  emailBrandHeader,
  sendVerificationEmail,
} from '../services/transactionalEmail.js';

const { isDatabaseUnavailableError, sanitizeDatabaseError } = databaseConfig;
const DATABASE_UNAVAILABLE_MESSAGE = 'The service is temporarily unavailable. Please try again later.';

// ─── Helpers ───────────────────────────────────────────────────────

const signToken = (user, policy, twoFactorVerified = false) =>
  jwt.sign(
    { id: user.id, email: user.email, role: user.role, mfa_verified: twoFactorVerified },
    process.env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: Math.min(24 * 60 * 60, policy.session_timeout_minutes * 60),
      issuer: process.env.JWT_ISSUER || '10th-west-moto-api',
      audience: process.env.JWT_AUDIENCE || '10th-west-moto-web',
      subject: String(user.id),
      jwtid: crypto.randomUUID(),
    }
  );

const isGoogleManagedEmail = (row) => (
  row.google_email_managed === undefined
    ? String(row.oauth_provider || '').toLowerCase() === 'google'
    : Boolean(row.google_email_managed)
);

const sanitizeUser = (row) => ({
  id: row.id,
  name: String(row.name || '').trim() || String(row.email || '').split('@')[0] || 'Customer',
  email: row.email,
  role: row.role,
  phone: row.phone,
  phone_verification: getPhoneVerificationState(row.phone),
  avatar: row.avatar,
  store_credit: parseFloat(row.store_credit || 0),
  is_active: row.is_active,
  two_factor_enabled: row.two_factor_enabled || false,
  oauth_provider: row.oauth_provider || null,
  email_managed_by_google: isGoogleManagedEmail(row),
  email_change_allowed: !isGoogleManagedEmail(row),
  has_local_password: Boolean(row.password_hash && row.password_hash !== 'DELETED'),
  last_login: row.last_login,
  email_verified: row.email_verified || false,
});

const getUserFromSupabaseRestByEmail = async (email) => {
  const rows = await supabaseRestFetch('users', {
    select: 'id,name,email,role,phone,avatar,store_credit,is_active,is_deleted,two_factor_enabled,two_factor_secret,oauth_provider,last_login,email_verified,password_hash,email_verification_token,email_verification_expires,email_verification_sent_at',
    email: `eq.${email}`,
    limit: 1,
  });

  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
};

const getUserFromSupabaseRestById = async (id) => {
  const rows = await supabaseRestFetch('users', {
    select: 'id,name,email,role,phone,avatar,store_credit,is_active,two_factor_enabled,oauth_provider,last_login,email_verified,created_at,password_hash',
    id: `eq.${id}`,
    limit: 1,
  });

  const user = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  if (!user) return null;

  const oauthAccounts = await supabaseRestFetch('user_oauth_accounts', {
    select: 'provider,provider_email',
    user_id: `eq.${id}`,
  });
  const googleAccount = Array.isArray(oauthAccounts)
    ? oauthAccounts.find((account) => String(account.provider || '').toLowerCase() === 'google')
    : null;
  const currentEmail = String(user.email || '').trim().toLowerCase();
  const providerEmail = String(googleAccount?.provider_email || '').trim().toLowerCase();

  return {
    ...user,
    google_email_managed: googleAccount
      ? Boolean(providerEmail && providerEmail === currentEmail)
      : String(user.oauth_provider || '').toLowerCase() === 'google',
  };
};

const updateUserViaSupabaseRest = async (id, patch) => {
  const rows = await supabaseRestRequest('users', {
    method: 'PATCH',
    queryParams: { id: `eq.${id}` },
    prefer: 'return=representation',
    body: patch,
  });

  return Array.isArray(rows) ? rows[0] : rows;
};

const upsertRegistrationOtpViaSupabaseRest = async ({ email, otpHash, expiresAt }) => {
  const rows = await supabaseRestRequest('registration_otps', {
    method: 'POST',
    queryParams: { on_conflict: 'email' },
    prefer: 'resolution=merge-duplicates,return=representation',
    body: {
      email,
      otp_hash: otpHash,
      expires_at: expiresAt.toISOString(),
    },
  });

  return Array.isArray(rows) ? rows[0] : rows;
};

const getSessionExpiresAt = (policy) => new Date(Date.now() + Math.min(getSessionTtlMs(), policy.session_timeout_minutes * 60_000));

const EMAIL_VERIFICATION_WINDOW_MINUTES = Math.min(
  3,
  Math.max(1, Number.parseInt(process.env.EMAIL_VERIFICATION_WINDOW_MINUTES || '3', 10) || 3)
);
const BCRYPT_ROUNDS = 12;
const VERIFICATION_LOCK_TIMEOUT_MS = 5000;
const VERIFICATION_STATEMENT_TIMEOUT_MS = 7000;
const VERIFICATION_RESPONSE_TIMEOUT_MS = 8000;
const VERIFIED_TOKEN_LOOKBACK_HOURS = 24;
const SESSION_PERSIST_TIMEOUT_MS = 1000;
const VERIFICATION_RESEND_COOLDOWN_SECONDS = Math.min(
  900,
  Math.max(30, Number.parseInt(process.env.VERIFICATION_RESEND_COOLDOWN_SECONDS || '60', 10) || 60)
);
const OAUTH_DELETION_REAUTH_WINDOW_MS = 15 * 60 * 1000;

const hashToken = (value) =>
  crypto.createHash('sha256').update(value).digest('hex');

const isTransientVerificationDbError = (error) => {
  const code = String(error?.code || '');
  return code === '55P03' || code === '57014' || code === '40P01';
};

const queuePostVerificationTasks = ({
  userId,
  guestCartSessionId,
  ipAddress,
  userAgent,
  activityAction = 'email_verified',
}) => {
  const tasks = [
    logActivity({ userId, action: activityAction, ipAddress, userAgent }),
  ];

  if (guestCartSessionId && userId) {
    tasks.push(mergeGuestCartIntoUserCart(guestCartSessionId, userId));
  }

  void Promise.allSettled(tasks).then((results) => {
    results.forEach((result) => {
      if (result.status === 'rejected') {
        console.warn('Post-verification task failed:', sanitizeDatabaseError(result.reason));
      }
    });
  });
};

const getPostVerificationRedirectPath = (user) => {
  const role = String(user?.role || '').toLowerCase();

  if (role === 'super_admin') return '/super-admin';
  if (role === 'owner' || role === 'admin' || role === 'store_staff') return '/admin';

  return '/';
};

const getSessionCookieSameSite = () => {
  const configured = String(process.env.COOKIE_SAME_SITE || process.env.SESSION_COOKIE_SAMESITE || '').trim().toLowerCase();
  if (['lax', 'strict', 'none'].includes(configured)) {
    return configured;
  }

  return process.env.NODE_ENV === 'production' ? 'lax' : 'lax';
};

const isSessionCookieSecure = () => {
  const configured = String(process.env.COOKIE_SECURE || '').trim().toLowerCase();
  if (['true', '1', 'yes'].includes(configured)) return true;
  if (['false', '0', 'no'].includes(configured)) return false;
  return getSessionCookieSameSite() === 'none' || process.env.NODE_ENV === 'production';
};

const saveRequestSession = (req) =>
  new Promise((resolve, reject) => {
    if (!req.session) return resolve();
    req.session.save((error) => (error ? reject(error) : resolve()));
  });

const withTimeout = (promise, timeoutMs, label) =>
  new Promise((resolve, reject) => {
    const timerId = setTimeout(() => {
      const error = new Error(`${label} timed out`);
      error.code = 'ASYNC_OPERATION_TIMEOUT';
      reject(error);
    }, timeoutMs);

    Promise.resolve(promise)
      .then((result) => {
        clearTimeout(timerId);
        resolve(result);
      })
      .catch((error) => {
        clearTimeout(timerId);
        reject(error);
      });
  });

const bindAuthenticatedSession = async (req, user, token) => {
  if (!req.session || !user?.id || !token) return;

  req.session.auth = {
    userId: user.id,
    role: user.role || null,
    tokenHash: hashToken(token),
    authenticatedAt: Date.now(),
    twoFactorVerified: jwt.decode(token)?.mfa_verified === true,
  };

  if (req.session.cookie) req.session.cookie.maxAge = Math.min(getSessionTtlMs(), (await securityPolicy.get()).session_timeout_minutes * 60_000);
  await saveRequestSession(req);
};

const prepareAuthenticatedSession = async (req, user, token, { strict = true } = {}) => {
  try {
    await withTimeout(rotateGuestSession(req), SESSION_PERSIST_TIMEOUT_MS, 'rotateGuestSession');
  } catch (error) {
    console.warn('Unable to rotate guest session before auth response:', sanitizeDatabaseError(error));
    if (strict) {
      const sessionError = new Error('Unable to establish a secure application session');
      sessionError.code = 'OAUTH_SESSION_FAILED';
      sessionError.cause = error;
      throw sessionError;
    }
  }

  try {
    await withTimeout(bindAuthenticatedSession(req, user, token), SESSION_PERSIST_TIMEOUT_MS, 'bindAuthenticatedSession');
  } catch (error) {
    console.warn('Unable to persist authenticated session before auth response:', sanitizeDatabaseError(error));
    if (strict) {
      const sessionError = new Error('Unable to establish a secure application session');
      sessionError.code = 'OAUTH_SESSION_FAILED';
      sessionError.cause = error;
      throw sessionError;
    }
  }
};

const isLocalUrl = (hostname) =>
  ['localhost', '127.0.0.1'].includes(hostname) ||
  hostname.startsWith('192.168.') ||
  hostname.startsWith('10.') ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(hostname);

const getFrontendUrl = () => {
  const frontendUrl = resolveFrontendOrigin();
  const url = new URL(frontendUrl);

  if (String(process.env.NODE_ENV).toLowerCase() === 'production'
    && (isLocalUrl(url.hostname) || ['[::1]', '::1', '0.0.0.0'].includes(url.hostname))) {
    console.warn('EMAIL_LINK_CONFIGURATION_FAILED', { code: 'EMAIL_FRONTEND_URL_INVALID' });
    throw Object.assign(new Error('A public frontend origin is required for email links.'), { code: 'EMAIL_FRONTEND_URL_INVALID' });
  }

  if (!isLocalUrl(url.hostname)) {
    url.protocol = 'https:';
  }

  return url;
};

const createVerificationToken = () => {
  const token = crypto.randomBytes(32).toString('hex');
  return {
    token,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_WINDOW_MINUTES * 60 * 1000),
  };
};

const BLOCKED_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.net',
  'example.org',
  'test.com',
  'invalid',
  'localhost',
]);

const EMAIL_DNS_TIMEOUT_MS = 1500;

const assertEmailDomainCanReceiveMail = async (email) => {
  const domain = String(email || '').split('@')[1]?.toLowerCase();
  if (!domain || BLOCKED_EMAIL_DOMAINS.has(domain)) {
    const error = new Error('Use a real email address that can receive verification emails.');
    error.status = 400;
    error.fieldErrors = { email: 'Use a real email address that can receive verification emails.' };
    throw error;
  }

  const lookup = dns.resolveMx(domain);
  const timeout = new Promise((_, reject) => {
    setTimeout(() => {
      const error = new Error('Email validation timed out. Please try again.');
      error.code = 'EMAIL_DNS_TIMEOUT';
      reject(error);
    }, EMAIL_DNS_TIMEOUT_MS);
  });

  try {
    const records = await Promise.race([lookup, timeout]);
    const canReceiveMail = Array.isArray(records) && records.some((record) => String(record.exchange || '').trim());
    if (canReceiveMail) return;
  } catch (error) {
    if (error?.code === 'EMAIL_DNS_TIMEOUT') {
      console.warn(`Email domain MX validation timed out for ${domain}; continuing with verification email send.`);
      return;
    }
  }

  const error = new Error('Use a real email address that can receive verification emails.');
  error.status = 400;
  error.fieldErrors = { email: 'This email domain cannot receive verification emails.' };
  throw error;
};

const buildVerificationUrl = (token) => {
  const url = getFrontendUrl();
  url.hash = `/verify-email?token=${encodeURIComponent(token)}`;
  return url.toString();
};

const persistSession = async (client, user, ipAddress, userAgent, twoFactorVerified = false) => {
  const policy = await securityPolicy.get();
  const token = signToken(user, policy, twoFactorVerified);
  const tokenHash = hashToken(token);
  const expiresAt = getSessionExpiresAt(policy);

  // Serialize issuance with locks acquired after the initial credential check.
  const inserted = await client.query(
    `INSERT INTO sessions (user_id, token_hash, ip_address, user_agent, expires_at)
     SELECT id, $2, $3, $4, $5 FROM users
     WHERE id = $1 AND login_security_locked_at IS NULL AND login_lock_stage < 3
       AND (locked_until IS NULL OR locked_until <= NOW())
     FOR UPDATE`,
    [user.id, tokenHash, ipAddress, userAgent, expiresAt]
  );

  return inserted.rowCount === 0 ? null : token;
};

const deliverAccountVerificationEmail = async ({ email, name, token, userId, requestId }) => {
  console.info('ACCOUNT_CREATE_VERIFICATION_SEND_START', { request_id: requestId, user_id: userId });

  const result = await sendVerificationEmail({
    email,
    name,
    verificationUrl: buildVerificationUrl(token),
    expiresInMinutes: EMAIL_VERIFICATION_WINDOW_MINUTES,
    requestId,
    userId,
  });

  if (result.accepted) {
    console.info('ACCOUNT_CREATE_VERIFICATION_SEND_SUCCESS', { request_id: requestId, user_id: userId });
    return 'sent';
  }

  const pending = result.code === 'EMAIL_PROVIDER_TIMEOUT';
  console.warn('ACCOUNT_CREATE_VERIFICATION_SEND_FAILED', {
    request_id: requestId,
    user_id: userId,
    reason: pending ? 'timeout' : result.code,
  });
  return pending ? 'pending' : 'failed';
};

const recordVerificationEmailSubmitted = async ({ userId, client = null }) => {
  try {
    if (client) {
      await client.query(
        'UPDATE users SET email_verification_sent_at = NOW() WHERE id = $1',
        [userId]
      );
      return;
    }

    if (shouldUseDatabaseReadFallback()) {
      await updateUserViaSupabaseRest(userId, {
        email_verification_sent_at: new Date().toISOString(),
      });
      return;
    }

    await pool.query(
      'UPDATE users SET email_verification_sent_at = NOW() WHERE id = $1',
      [userId]
    );
  } catch (error) {
    // Delivery already succeeded and the token remains valid. A missing cooldown
    // timestamp must not turn a successful registration into a failed one.
    console.warn('Unable to record verification email submission:', sanitizeDatabaseError(error));
  }
};

const registrationDeliveryResponse = ({ deliveryStatus, existing = false }) => {
  if (deliveryStatus === 'sent') {
    return existing
      ? 'This email is already registered but not verified. A new verification email has been sent.'
      : 'Registration successful. Please check your email to verify your account.';
  }

  if (deliveryStatus === 'pending') {
    return existing
      ? 'Your account is still pending verification. Email delivery is taking longer than expected; you can resend shortly.'
      : 'Account created. Verification delivery is pending; you can resend shortly if it does not arrive.';
  }

  return existing
    ? 'Your account is still pending verification, but the verification email could not be sent. Please use resend verification.'
    : 'Account created, but the verification email could not be sent. Please use resend verification.';
};

// ─── Record login attempt ──────────────────────────────────────────
const recordLoginAttempt = async (email, ip, success, policy = null) => {
  await pool.query('INSERT INTO login_attempts (email, ip_address, success) VALUES ($1, $2, $3)', [email, ip, success]);
  if (!success) {
    policy ||= await securityPolicy.get();
    return recordPasswordFailure(email, policy);
  }
};
const invalidCredentials = res => res.status(401).json({ message: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
const resetLoginState = async user => {
  const result = await pool.query(
    `UPDATE users SET login_attempts = 0, locked_until = NULL, login_lock_stage = 0, login_security_locked_at = NULL, last_login = NOW()
     WHERE id = $1 AND login_security_locked_at IS NULL AND login_lock_stage < 3 AND (locked_until IS NULL OR locked_until <= NOW()) RETURNING id`, [user.id]);
  return result.rowCount !== 0;
};

const verifySecondFactor = async (user, totpCode, recoveryCode) => {
  if (totpCode && user.two_factor_secret && speakeasy.totp.verify({
    secret: decryptTwoFactorSecret(user.two_factor_secret), encoding: 'base32', token: String(totpCode), window: 1,
  })) return true;
  if (!recoveryCode) return false;
  const recoveryHash = hashRecoveryCode(recoveryCode);
  // Consume once atomically, including simultaneous challenges.
  const result = await pool.query(
    `UPDATE users SET two_factor_recovery_hashes = two_factor_recovery_hashes - $2::text
     WHERE id = $1 AND two_factor_recovery_hashes ? $2 RETURNING id`, [user.id, recoveryHash]);
  return result.rowCount === 1;
};

const completeSecondFactorSession = async (req, user) => {
  const previousHash = req.session?.auth?.tokenHash
    || (req.headers?.authorization ? hashToken(req.headers.authorization.replace(/^Bearer\s+/i, '')) : null);
  if (!await resetLoginState(user)) return false;
  const token = await persistSession(pool, user, req.clientIp, req.clientUa, true);
  if (!token) return false;
  await prepareAuthenticatedSession(req, user, token, { strict: true });
  if (previousHash) await pool.query('UPDATE sessions SET is_active = false WHERE token_hash = $1', [previousHash]);
  return true;
};

export const challenge2FA = async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = result.rows[0];
    if (!user?.two_factor_enabled) return invalidCredentials(res);
    if (loginLockResponse(res, user)) return;
    if (!await verifySecondFactor(user, req.body?.totp_code, req.body?.recovery_code)) {
      const lock = await recordLoginAttempt(user.email, req.clientIp, false);
      if (loginLockResponse(res, lock)) return;
      await logActivity({ userId: user.id, action: 'login_2fa_failed', ipAddress: req.clientIp, userAgent: req.clientUa });
      return res.status(401).json({ message: 'Invalid two-factor authentication code.', code: 'TWO_FACTOR_INVALID' });
    }
    if (!await completeSecondFactorSession(req, user)) return invalidCredentials(res);
    await logActivity({ userId: user.id, action: 'login_2fa_verified', ipAddress: req.clientIp, userAgent: req.clientUa });
    return res.json({ message: 'Two-factor authentication verified.' });
  } catch (error) {
    console.error('Two-factor challenge failed:', sanitizeDatabaseError(error));
    return res.status(500).json({ message: 'Unable to verify two-factor authentication.' });
  }
};

export const sendRegistrationOtp = async (req, res) => {
  const { email, name } = req.body;
  try {
    let existingUser = null;
    if (shouldUseDatabaseReadFallback()) {
      existingUser = await getUserFromSupabaseRestByEmail(email);
    } else {
      const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
      existingUser = existing.rows[0] || null;
    }

    if (existingUser) {
      return res.status(400).json({ message: 'Email already registered' });
    }

    await assertEmailDomainCanReceiveMail(email);

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    if (shouldUseDatabaseReadFallback()) {
      await upsertRegistrationOtpViaSupabaseRest({ email, otpHash, expiresAt });
    } else {
      await pool.query(
        `INSERT INTO registration_otps (email, otp_hash, expires_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE SET otp_hash = $2, expires_at = $3`,
        [email, otpHash, expiresAt]
      );
    }

    const otpEmailResult = await sendTransactionalEmail({
      to: email,
      subject: 'Your Registration Code - 10th West Moto',
      text: `Hi ${name || 'there'},\n\nYour registration code is ${otp}. It expires in 15 minutes.\n\nIf you did not request this, you may ignore this email.`,
      html: `
        <!DOCTYPE html><html><head><style>
          body{font-family:Arial,sans-serif;line-height:1.6;color:#333}
          .container{max-width:600px;margin:0 auto;padding:20px}
          .header{background:#12204e;color:white;padding:30px;text-align:center;border-radius:12px 12px 0 0}
          .content{padding:30px;background:#f8fafc}
          .otp{display:inline-block;padding:12px 24px;background:#ed621d;color:#05070b;text-decoration:none;border-radius:8px;font-size:24px;font-weight:bold;letter-spacing:4px;margin:20px 0}
          .footer{text-align:center;padding:20px;color:#94a3b8;font-size:12px}
        </style></head><body>
          <div class="container">
            ${emailBrandHeader(process.env.FRONTEND_URL)}
            <div class="content">
              <h2>Hi ${name || 'there'},</h2>
              <p>Please use the verification code below to complete your registration:</p>
              <div style="text-align:center"><span class="otp">${otp}</span></div>
              <p style="font-size:12px;color:#64748b">This code will expire in 15 minutes. Wait! If you did not request this, you can safely ignore this email.</p>
            </div>
            <div class="footer"><p>10th West Moto - Motorcycle Parts & Accessories</p></div>
          </div>
        </body></html>
      `,
      requestId: crypto.randomUUID(),
    });

    if (!otpEmailResult.accepted) {
      const error = new Error('Registration code delivery was not accepted.');
      error.code = otpEmailResult.code;
      throw error;
    }

    res.json({ message: 'Verification code sent to your email.' });
  } catch (error) {
    console.error('Send OTP error:', sanitizeDatabaseError(error));
    if (error?.status && error.fieldErrors) {
      return res.status(error.status).json({
        message: error.message || 'Please use a valid email address.',
        fieldErrors: error.fieldErrors || {},
      });
    }
    if (error?.status) {
      return res.status(202).json({
        message: 'Verification code request accepted. Please continue with email verification.',
        degraded: true,
      });
    }
    if (isDatabaseConnectivityError(error)) {
      return res.status(202).json({
        message: 'Verification code request accepted. Please continue with email verification.',
        degraded: true,
      });
    }
    res.status(500).json({ message: 'Failed to send verification code' });
  }
};

// ─── REGISTER ──────────────────────────────────────────────────────
export const register = async (req, res) => {
  const {
    name,
    email,
    password,
    consent_given,
    age_confirmed,
  } = req.validatedData || req.body;

  let client;
  const requestId = crypto.randomUUID();
  console.info('ACCOUNT_CREATE_START', { request_id: requestId });

  try {
    const policyError = passwordPolicyError(password, await securityPolicy.get());
    if (policyError) return res.status(400).json({ message: policyError, fieldErrors: { password: policyError } });
    if (shouldUseDatabaseReadFallback()) {
      const existingUser = await getUserFromSupabaseRestByEmail(email);
      const verificationToken = createVerificationToken();

      if (existingUser) {
        if (existingUser.email_verified) {
          return res.status(409).json({
            message: 'Email already in use.',
            fieldErrors: {
              email: 'This email is already in use.',
            },
          });
        }

        const deliveryStatus = await deliverAccountVerificationEmail({
          email: existingUser.email,
          name: existingUser.name,
          token: verificationToken.token,
          userId: existingUser.id,
          requestId,
        });

        if (deliveryStatus === 'sent') {
          await updateUserViaSupabaseRest(existingUser.id, {
            email_verification_token: verificationToken.tokenHash,
            email_verification_expires: verificationToken.expiresAt.toISOString(),
            email_verification_sent_at: new Date().toISOString(),
          });
        }

        console.info('ACCOUNT_CREATE_DONE', { request_id: requestId, user_id: existingUser.id, delivery_status: deliveryStatus, existing: true });
        return res.json({
          message: registrationDeliveryResponse({ deliveryStatus, existing: true }),
          requiresVerification: true,
          email,
          verificationDelivery: deliveryStatus,
          verification_email_submitted: deliveryStatus === 'sent',
          degraded: deliveryStatus !== 'sent',
        });
      }

      await assertEmailDomainCanReceiveMail(email);

      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      const rows = await supabaseRestRequest('users', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          name,
          email,
          password_hash: passwordHash,
          role: 'customer',
          email_verified: false,
          consent_given_at: consent_given ? new Date().toISOString() : null,
          age_confirmed_at: age_confirmed ? new Date().toISOString() : null,
          email_verification_token: verificationToken.tokenHash,
          email_verification_expires: verificationToken.expiresAt.toISOString(),
        },
      });
      const newUser = Array.isArray(rows) ? rows[0] : rows;
      console.info('ACCOUNT_CREATE_USER_CREATED', { request_id: requestId, user_id: newUser.id });

      const deliveryStatus = await deliverAccountVerificationEmail({
        email: newUser.email,
        name: newUser.name,
        token: verificationToken.token,
        userId: newUser.id,
        requestId,
      });

      if (deliveryStatus === 'sent') {
        await recordVerificationEmailSubmitted({ userId: newUser.id });
      }

      console.info('ACCOUNT_CREATE_DONE', { request_id: requestId, user_id: newUser.id, delivery_status: deliveryStatus, existing: false });
      return res.status(201).json({
        message: registrationDeliveryResponse({ deliveryStatus }),
        requiresVerification: true,
        email,
        verificationDelivery: deliveryStatus,
        verification_email_submitted: deliveryStatus === 'sent',
        degraded: deliveryStatus !== 'sent',
      });
    }

    // Keep external DNS work and CPU-heavy hashing outside the database transaction.
    // The unique email constraint remains the final duplicate-registration guard.
    const [, passwordHash] = await Promise.all([
      assertEmailDomainCanReceiveMail(email),
      bcrypt.hash(password, BCRYPT_ROUNDS),
    ]);

    client = await pool.connect();
    await client.query('BEGIN');

    const existingResult = await client.query(
      'SELECT id, name, email, email_verified FROM users WHERE email = $1 FOR UPDATE',
      [email]
    );

    const verificationToken = createVerificationToken();

    if (existingResult.rows.length > 0) {
      const existingUser = existingResult.rows[0];

      if (existingUser.email_verified) {
        await client.query('ROLLBACK');
        client.release();
        client = null;
        return res.status(409).json({
          message: 'Email already in use.',
          fieldErrors: {
            email: 'This email is already in use.',
          },
        });
      }

      // Release the row lock and pool connection before contacting the email provider.
      await client.query('ROLLBACK');
      client.release();
      client = null;

      const deliveryStatus = await deliverAccountVerificationEmail({
        email: existingUser.email,
        name: existingUser.name,
        token: verificationToken.token,
        userId: existingUser.id,
        requestId,
      });

      if (deliveryStatus === 'sent') {
        await pool.query(
          `UPDATE users
           SET email_verification_token = $1,
               email_verification_expires = $2,
               email_verification_sent_at = NOW()
           WHERE id = $3`,
          [verificationToken.tokenHash, verificationToken.expiresAt, existingUser.id]
        );
      }

      console.info('ACCOUNT_CREATE_DONE', { request_id: requestId, user_id: existingUser.id, delivery_status: deliveryStatus, existing: true });
      return res.json({
        message: registrationDeliveryResponse({ deliveryStatus, existing: true }),
        requiresVerification: true,
        email,
        verificationDelivery: deliveryStatus,
        verification_email_submitted: deliveryStatus === 'sent',
        degraded: deliveryStatus !== 'sent',
      });
    }

    const newUserResult = await client.query(
      `INSERT INTO users (
         name, email, password_hash, role, email_verified,
         consent_given_at, age_confirmed_at, email_verification_token, email_verification_expires
       )
       VALUES ($1, $2, $3, 'customer', false, $4, $5, $6, $7)
       RETURNING id, name, email`,
      [
        name,
        email,
        passwordHash,
        consent_given ? new Date() : null,
        age_confirmed ? new Date() : null,
        verificationToken.tokenHash,
        verificationToken.expiresAt,
      ]
    );

    await client.query('COMMIT');
    client.release();
    client = null;
    const createdUser = newUserResult.rows[0];
    console.info('ACCOUNT_CREATE_USER_CREATED', { request_id: requestId, user_id: createdUser.id });

    const deliveryStatus = await deliverAccountVerificationEmail({
      email: createdUser.email,
      name: createdUser.name,
      token: verificationToken.token,
      userId: createdUser.id,
      requestId,
    });

    if (deliveryStatus === 'sent') {
      await recordVerificationEmailSubmitted({ userId: createdUser.id });
    }

    console.info('ACCOUNT_CREATE_DONE', { request_id: requestId, user_id: createdUser.id, delivery_status: deliveryStatus, existing: false });
    res.status(201).json({
      message: registrationDeliveryResponse({ deliveryStatus }),
      requiresVerification: true,
      email,
      verificationDelivery: deliveryStatus,
      verification_email_submitted: deliveryStatus === 'sent',
      degraded: deliveryStatus !== 'sent',
    });
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {}
    }

    console.error('Registration error:', sanitizeDatabaseError(error));
    console.info('ACCOUNT_CREATE_DONE', { request_id: requestId, outcome: 'failed', reason: String(error?.code || error?.name || 'registration_failed').slice(0, 80) });

    if (error?.code === '23505') {
      return res.status(409).json({
        message: 'Email already in use.',
        fieldErrors: {
          email: 'This email is already in use.',
        },
      });
    }

    if (error?.status) {
      const status = error.status === 409 ? 409 : error.status;
      return res.status(status).json({
        message: error.message || 'Please correct the highlighted fields.',
        fieldErrors: error.status === 409
          ? { email: 'This email is already in use.' }
          : (error.fieldErrors || {}),
      });
    }

    res.status(500).json({ message: 'Failed to create account' });
  } finally {
    client?.release();
  }
};

export const login = async (req, res) => {
  const { email, password, totp_code: totpCode, recovery_code: recoveryCode } = req.validatedData || req.body;
  const ipAddress = req.clientIp;
  const userAgent = req.clientUa;
  const guestCartSessionId = req.session?.cartSessionId || null;

  try {
    const policy = await securityPolicy.get();
    const result = await pool.query(
      `SELECT users.*,
              (
                EXISTS (
                  SELECT 1 FROM user_oauth_accounts oauth
                  WHERE oauth.user_id = users.id
                    AND oauth.provider = 'google'
                    AND LOWER(oauth.provider_email) = LOWER(users.email)
                )
                OR (
                  LOWER(COALESCE(users.oauth_provider, '')) = 'google'
                  AND NOT EXISTS (
                    SELECT 1 FROM user_oauth_accounts oauth
                    WHERE oauth.user_id = users.id AND oauth.provider = 'google'
                  )
                )
              ) AS google_email_managed
       FROM users
       WHERE users.email = $1`,
      [email]
    );

    if (result.rows.length === 0) {
      const lock = await recordLoginAttempt(email, ipAddress, false, policy);
      return loginLockResponse(res, lock) || invalidCredentials(res);
    }

    const user = result.rows[0];
    if (loginLockResponse(res, user)) return;

    if (!user.is_active || user.is_deleted) {
      return invalidCredentials(res);
    }

    const isValid = await bcrypt.compare(password, user.password_hash || '');

    if (!isValid) {
      const lock = await recordLoginAttempt(email, ipAddress, false, policy);
      return loginLockResponse(res, lock) || invalidCredentials(res);
    }

    if (!user.email_verified) {
      return res.status(403).json({
        message: 'Your account is not verified. Please check your email.',
        requiresVerification: true,
        email: user.email,
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    if (user.two_factor_enabled) {
      if (!totpCode && !recoveryCode) {
        return res.json({
          requires_2fa: true,
          code: 'TWO_FACTOR_REQUIRED',
          message: 'Enter the code from your authenticator app.',
        });
      }

      if (!await verifySecondFactor(user, totpCode, recoveryCode)) {
        const lock = await recordLoginAttempt(email, ipAddress, false, policy);
        if (loginLockResponse(res, lock)) return;
        await logActivity({ userId: user.id, action: 'login_2fa_failed', ipAddress, userAgent });
        return res.status(401).json({ message: 'Invalid two-factor authentication code.', code: 'TWO_FACTOR_INVALID', requires_2fa: true });
      }
    }

    try {
      await mergeGuestCartIntoUserCart(guestCartSessionId, user.id);
    } catch (cartMergeError) {
      console.warn('Unable to merge guest cart during login:', sanitizeDatabaseError(cartMergeError));
    }

    if (!await resetLoginState(user)) return invalidCredentials(res);
    const token = await persistSession(pool, user, ipAddress, userAgent, Boolean(user.two_factor_enabled));
    if (!token) return invalidCredentials(res);
    await prepareAuthenticatedSession(req, user, token);

    // Post-login bookkeeping must not block a valid authentication response.
    void (async () => {
      try {
        await recordLoginAttempt(email, ipAddress, true);
        await logActivity({ userId: user.id, action: 'login', ipAddress, userAgent });
      } catch (bookkeepingError) {
        console.warn('Unable to complete login bookkeeping:', sanitizeDatabaseError(bookkeepingError));
      }
    })();

    res.json({ user: policyUser(sanitizeUser({ ...user, last_login: new Date(), email_verified: true }), policy, Boolean(user.two_factor_enabled)) });
  } catch (error) {
    console.error('Login error:', sanitizeDatabaseError(error));
    if (isDatabaseUnavailableError(error)) {
      return res.status(503).json({
        message: DATABASE_UNAVAILABLE_MESSAGE,
        code: 'DATABASE_UNAVAILABLE',
      });
    }

    res.status(500).json({
      message: 'Login failed',
      code: 'LOGIN_FAILED',
    });
  }
};

export const logout = async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader) {
      const token = authHeader.split(' ')[1];
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      await pool.query('UPDATE sessions SET is_active = false WHERE token_hash = $1', [tokenHash]);
    } else if (req.session?.auth?.tokenHash) {
      await pool.query('UPDATE sessions SET is_active = false WHERE token_hash = $1', [req.session.auth.tokenHash]);
    }

    if (req.session) {
      await new Promise((resolve) => {
        req.session.destroy(() => resolve());
      });
      res.clearCookie('twm.sid', {
        httpOnly: true,
        sameSite: getSessionCookieSameSite(),
        secure: isSessionCookieSecure(),
        path: '/',
      });
    }

    await rotateGuestSession(req);
    await logActivity({ userId: req.user?.id, action: 'logout', ipAddress: req.clientIp, userAgent: req.clientUa });
    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    console.error('Logout error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error during logout' });
  }
};

// ─── GET PROFILE ───────────────────────────────────────────────────
export const getMyPermissions = async (req, res) => {
  try {
    if (['owner', 'super_admin', 'admin'].includes(req.user.role)) {
      const result = await pool.query('SELECT name FROM permissions ORDER BY name');
      return res.json({ permissions: result.rows.map((row) => row.name) });
    }

    const result = await pool.query(
      `SELECT p.name
       FROM permissions p
       WHERE COALESCE(
         (SELECT up.granted FROM user_permissions up
          WHERE up.user_id = $1 AND up.permission_id = p.id),
         EXISTS(
           SELECT 1 FROM role_permissions rp
           WHERE rp.role = $2 AND rp.permission_id = p.id
         ),
         false
       )
       ORDER BY p.name`,
      [req.user.id, req.user.role],
    );
    return res.json({ permissions: result.rows.map((row) => row.name) });
  } catch (error) {
    console.error('Permission profile error:', sanitizeDatabaseError(error));
    return res.status(500).json({ message: 'Permissions could not be loaded.', code: 'PERMISSIONS_LOAD_FAILED' });
  }
};

export const getProfile = async (req, res) => {
  try {
    if (shouldUseDatabaseReadFallback()) {
      const user = await getUserFromSupabaseRestById(req.user.id);
      if (!user) return res.status(404).json({ message: 'User not found' });
      return res.json(policyUser(sanitizeUser(user), await securityPolicy.get(), req.twoFactorVerified));
    }

    const result = await pool.query(
      `SELECT users.id, users.name, users.email, users.role, users.phone, users.avatar,
              users.store_credit, users.is_active, users.two_factor_enabled, users.oauth_provider,
              users.last_login, users.email_verified, users.created_at, users.password_hash,
              (
                EXISTS (
                  SELECT 1 FROM user_oauth_accounts oauth
                  WHERE oauth.user_id = users.id
                    AND oauth.provider = 'google'
                    AND LOWER(oauth.provider_email) = LOWER(users.email)
                )
                OR (
                  LOWER(COALESCE(users.oauth_provider, '')) = 'google'
                  AND NOT EXISTS (
                    SELECT 1 FROM user_oauth_accounts oauth
                    WHERE oauth.user_id = users.id AND oauth.provider = 'google'
                  )
                )
              ) AS google_email_managed
       FROM users WHERE users.id = $1`,
      [req.user.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });
    res.json(policyUser(sanitizeUser(result.rows[0]), await securityPolicy.get(), req.twoFactorVerified));
  } catch (error) {
    console.error('Get profile error:', sanitizeDatabaseError(error));
    if (isDatabaseConnectivityError(error)) {
      try {
        const user = await getUserFromSupabaseRestById(req.user.id);
        if (!user) return res.status(404).json({ message: 'User not found' });
        return res.json(policyUser(sanitizeUser(user), await securityPolicy.get(), req.twoFactorVerified));
      } catch (fallbackError) {
        console.error('Get profile Supabase REST fallback error:', sanitizeDatabaseError(fallbackError));
      }
    }
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── FORGOT PASSWORD ───────────────────────────────────────────────
export const forgotPassword = async (req, res) => {
  const { email } = req.validatedData || req.body;
  const genericResponse = 'If an account exists for this email, password reset instructions have been sent.';
  const requestId = crypto.randomUUID();

  try {
    const user = shouldUseDatabaseReadFallback()
      ? await getUserFromSupabaseRestByEmail(email)
      : (await pool.query('SELECT id, name, email, oauth_provider, password_hash FROM users WHERE email = $1', [email])).rows[0];

    if (!user) {
      return res.json({ message: genericResponse });
    }

    if (user.oauth_provider && !user.password_hash) {
      return res.json({ message: genericResponse });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    if (shouldUseDatabaseReadFallback()) {
      await updateUserViaSupabaseRest(user.id, {
        password_reset_token: hashedToken,
        password_reset_expires: expires.toISOString(),
      });
    } else {
      await pool.query(
        'UPDATE users SET password_reset_token = $1, password_reset_expires = $2 WHERE id = $3',
        [hashedToken, expires, user.id]
      );
    }

    const frontendUrl = getFrontendUrl();
    // Security: token-only URL — no email/PII in URL (RA 10173 §20)
    frontendUrl.hash = `/reset-password?token=${encodeURIComponent(resetToken)}`;
    const resetUrl = frontendUrl.toString();

    const emailResult = await sendPasswordResetEmail({
      email: user.email,
      name: user.name,
      resetUrl,
      requestId,
      userId: user.id,
    });
    if (!emailResult.accepted) {
      console.warn('PASSWORD_RESET_EMAIL_FAILED', {
        request_id: requestId, user_id: user.id, provider: emailResult.provider, code: emailResult.code,
      });
      return res.json({ message: genericResponse });
    }

    await logActivity({ userId: user.id, action: 'password_reset_requested', ipAddress: req.clientIp, userAgent: req.clientUa });
    res.json({ message: genericResponse });
  } catch (error) {
    console.error('Forgot password error:', { request_id: requestId, error: sanitizeDatabaseError(error) });
    res.json({ message: genericResponse });
  }
};

// ─── VERIFY RESET TOKEN ────────────────────────────────────────────
export const verifyResetToken = async (req, res) => {
  const { token } = req.validatedData || req.body;

  try {
    if (!token) return res.status(400).json({ message: 'Token is required' });

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
    const result = await pool.query(
      'SELECT id, email, password_reset_expires FROM users WHERE password_reset_token = $1',
      [hashedToken]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ message: 'Invalid reset token' });
    }

    const user = result.rows[0];
    const expiresAt = new Date(user.password_reset_expires);
    if (expiresAt < new Date()) {
      await pool.query(
        'UPDATE users SET password_reset_token = NULL, password_reset_expires = NULL WHERE id = $1',
        [user.id]
      );
      return res.status(400).json({ message: 'Reset token has expired', code: 'RESET_TOKEN_EXPIRED' });
    }

    // Return masked email for confirmation (no PII leak)
    const maskedEmail = user.email.replace(/(.{2})(.*)(@.*)/, '$1***$3');
    res.json({ valid: true, email: maskedEmail, expires_at: expiresAt.toISOString() });
  } catch (error) {
    console.error('Verify reset token error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── RESET PASSWORD (token-only, no email in request) ──────────────
export const resetPassword = async (req, res) => {
  const { token, newPassword } = req.validatedData || req.body;

  try {
    const policyError = passwordPolicyError(newPassword, await securityPolicy.get());
    if (policyError) return res.status(400).json({ message: policyError });

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
    const result = await pool.query(
      'SELECT id, name, password_hash FROM users WHERE password_reset_token = $1 AND password_reset_expires > NOW()',
      [hashedToken]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ message: 'Invalid or expired reset token' });
    }

    const user = result.rows[0];

    // Prevent password reuse (RA 10173 §20 — security best practice)
    if (user.password_hash) {
      const isSamePassword = await bcrypt.compare(newPassword, user.password_hash);
      if (isSamePassword) {
        return res.status(400).json({ message: 'Cannot reuse your current password. Please choose a different one.' });
      }
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    // Atomically consume the token: two concurrent requests cannot both reset.
    const updated = await pool.query(
      `WITH reset_user AS (UPDATE users SET password_hash = $1, password_reset_token = NULL, password_reset_expires = NULL, failed_login_attempts = 0, login_attempts = 0, locked_until = NULL, login_lock_stage = 0, login_security_locked_at = NULL WHERE id = $2 AND password_reset_token = $3 AND password_reset_expires > NOW() RETURNING id), consumed AS (UPDATE password_reset_sms_challenges SET consumed_at = NOW() WHERE user_id IN (SELECT id FROM reset_user)) SELECT id FROM reset_user`,
      [hashedPassword, user.id, hashedToken]
    );
    if (updated.rowCount !== 1) return res.status(400).json({ message: 'Invalid or expired reset token' });

    // Invalidate all active sessions for security
    await pool.query('UPDATE sessions SET is_active = false WHERE user_id = $1', [user.id]);
    await logActivity({ userId: user.id, action: 'password_reset_completed', ipAddress: req.clientIp, userAgent: req.clientUa });

    res.json({ message: 'Password reset successfully. All sessions terminated. You can now login with your new password.' });
  } catch (error) {
    console.error('Reset password error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── CHANGE PASSWORD (authenticated) ──────────────────────────────
export const changePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  try {
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: 'Current password and new password are required.' });
    }

    const policyError = passwordPolicyError(newPassword, await securityPolicy.get());
    if (policyError) return res.status(400).json({ message: policyError });

    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });

    const currentPasswordHash = result.rows[0].password_hash;

    if (!currentPasswordHash) {
      return res.status(400).json({ message: 'This account does not have a password to change. Please use account recovery or set a password from your login provider settings.' });
    }

    const isValid = await bcrypt.compare(currentPassword, currentPasswordHash);
    if (!isValid) return res.status(401).json({ message: 'Current password is incorrect' });

    const isSamePassword = await bcrypt.compare(newPassword, currentPasswordHash);
    if (isSamePassword) {
      return res.status(400).json({ message: 'New password must be different from your current password.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await pool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [hashedPassword, req.user.id]);

    // Security: Invalidate all other active sessions (keep current one)
    const authHeader = req.headers.authorization;
    if (authHeader) {
      const currentToken = authHeader.split(' ')[1];
      const currentTokenHash = crypto.createHash('sha256').update(currentToken).digest('hex');
      await pool.query(
        'UPDATE sessions SET is_active = false WHERE user_id = $1 AND token_hash != $2',
        [req.user.id, currentTokenHash]
      );
    } else {
      await pool.query('UPDATE sessions SET is_active = false WHERE user_id = $1', [req.user.id]);
    }

    await logActivity({ userId: req.user.id, action: 'password_changed', ipAddress: req.clientIp, userAgent: req.clientUa });

    res.json({ message: 'Password changed successfully. All other sessions have been terminated.' });
  } catch (error) {
    console.error('Change password error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── 2FA: SETUP ───────────────────────────────────────────────────
export const setup2FA = async (req, res) => {
  try {
    if ((await securityPolicy.get())['2fa_enforcement'] === 'disabled') return res.status(403).json({ message: 'New two-factor enrollment is disabled by system policy.' });
    const user = await pool.query('SELECT id, email, password_hash, two_factor_enabled FROM users WHERE id = $1', [req.user.id]);
    if (user.rows.length === 0) return res.status(404).json({ message: 'User not found' });

    if (user.rows[0].two_factor_enabled) {
      return res.status(409).json({ message: 'Two-factor authentication is already enabled.' });
    }

    if (user.rows[0].password_hash) {
      const password = String(req.body?.password || '');
      if (!password) {
        return res.status(400).json({
          message: 'Enter your current password before enabling two-factor authentication.',
          code: 'PASSWORD_CONFIRMATION_REQUIRED',
        });
      }
      const passwordMatches = await bcrypt.compare(password, user.rows[0].password_hash);
      if (!passwordMatches) {
        return res.status(401).json({
          message: 'Current password is incorrect.',
          code: 'PASSWORD_CONFIRMATION_FAILED',
        });
      }
    }

    const secret = speakeasy.generateSecret({
      name: `10th West Moto (${user.rows[0].email})`,
      issuer: '10th West Moto',
    });

    const setup = await pool.query(
      `UPDATE users SET two_factor_secret=$1,two_factor_enabled=false,two_factor_recovery_hashes='[]'::jsonb WHERE id=$2 AND two_factor_enabled=false RETURNING id`,
      [encryptTwoFactorSecret(secret.base32), req.user.id]
    );
    if (setup.rowCount === 0) return res.status(409).json({ message: 'Two-factor setup changed. Please try again.' });
    const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url);

    // Security: Only return QR code, never expose the raw secret to the frontend
    res.json({ qrCode: qrCodeUrl, message: 'Scan the QR code with your authenticator app, then verify with a code.' });
  } catch (error) {
    console.error('2FA setup error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── 2FA: VERIFY (enable) ─────────────────────────────────────────
export const verify2FA = async (req, res) => {
  const { totp_code } = req.body;

  try {
    if ((await securityPolicy.get())['2fa_enforcement'] === 'disabled') return res.status(403).json({ message: 'New two-factor enrollment is disabled by system policy.' });
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });

    if (result.rows[0].two_factor_enabled) return res.status(409).json({ message: 'Two-factor authentication is already enabled. Use the challenge endpoint.' });
    if (loginLockResponse(res, result.rows[0])) return;
    const encryptedSecret = result.rows[0].two_factor_secret;
    if (!encryptedSecret) return res.status(400).json({ message: 'No 2FA setup in progress' });
    const secret = decryptTwoFactorSecret(encryptedSecret);

    const verified = speakeasy.totp.verify({ secret, encoding: 'base32', token: totp_code, window: 1 });
    if (!verified) {
      const lock = await recordLoginAttempt(result.rows[0].email, req.clientIp, false);
      if (loginLockResponse(res, lock)) return;
      return res.status(400).json({ message: 'Invalid code. Try again.' });
    }

    const recoveryCodes = generateRecoveryCodes();
    const enabled = await pool.query(
      `UPDATE users SET two_factor_enabled=true,two_factor_recovery_hashes=$2::jsonb WHERE id=$1 AND two_factor_enabled=false AND two_factor_secret=$3 RETURNING id`,
      [req.user.id, JSON.stringify(recoveryCodes.map(hashRecoveryCode)), encryptedSecret]
    );
    if (enabled.rowCount === 0) return res.status(409).json({ message: 'Two-factor setup changed. Please try again.' });
    if (!await completeSecondFactorSession(req, { ...result.rows[0], two_factor_enabled: true })) return invalidCredentials(res);
    await logActivity({ userId: req.user.id, action: '2fa_enabled', ipAddress: req.clientIp, userAgent: req.clientUa });

    res.json({ message: 'Two-factor authentication enabled successfully!', recovery_codes: recoveryCodes });
  } catch (error) {
    console.error('2FA verify error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── 2FA: DISABLE ──────────────────────────────────────────────────
export const disable2FA = async (req, res) => {
  const { password } = req.body;

  try {
    if ((await securityPolicy.get())['2fa_enforcement'] === 'required') return res.status(403).json({ message: 'Two-factor authentication is required by system policy.' });
    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });

    if (result.rows[0].password_hash) {
      if (!password) {
        return res.status(400).json({
          message: 'Enter your current password before disabling two-factor authentication.',
          code: 'PASSWORD_CONFIRMATION_REQUIRED',
        });
      }
      const isValid = await bcrypt.compare(password, result.rows[0].password_hash);
      if (!isValid) return res.status(401).json({ message: 'Invalid password' });
    }

    await pool.query(`UPDATE users SET two_factor_enabled=false,two_factor_secret=NULL,two_factor_recovery_hashes='[]'::jsonb WHERE id=$1`, [req.user.id]);
    await logActivity({ userId: req.user.id, action: '2fa_disabled', ipAddress: req.clientIp, userAgent: req.clientUa });

    res.json({ message: 'Two-factor authentication disabled' });
  } catch (error) {
    console.error('2FA disable error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── OAUTH CALLBACK ────────────────────────────────────────────────
const googleOAuthFailureReason = (error) => {
  switch (error?.code) {
    case 'OAUTH_EMAIL_REQUIRED': return 'GOOGLE_PROFILE_MISSING_EMAIL';
    case 'OAUTH_EMAIL_UNVERIFIED': return 'GOOGLE_EMAIL_NOT_VERIFIED';
    case 'OAUTH_ACCOUNT_CONFLICT': return 'GOOGLE_ACCOUNT_LINK_FAILED';
    case 'OAUTH_SESSION_FAILED':
    case 'ASYNC_OPERATION_TIMEOUT': return 'SESSION_SAVE_FAILED';
    case '23505': return 'USER_CREATION_FAILED';
    default: return 'GOOGLE_CALLBACK_ERROR';
  }
};

const googleOAuthFailureQueryReason = (error) => {
  switch (error?.code) {
    case 'OAUTH_ACCOUNT_LOCKED': return 'account_locked';
    case 'OAUTH_ACCOUNT_DEACTIVATED': return 'account_deactivated';
    case 'OAUTH_EMAIL_REQUIRED': return 'profile_missing_email';
    case 'OAUTH_EMAIL_UNVERIFIED': return 'email_not_verified';
    case 'OAUTH_ACCOUNT_CONFLICT': return 'user_create_failed';
    case 'OAUTH_SESSION_FAILED':
    case 'ASYNC_OPERATION_TIMEOUT': return 'session_save_failed';
    default: return 'callback_failed';
  }
};

const facebookOAuthFailureReason = (error) => {
  switch (error?.code) {
    case 'OAUTH_EMAIL_REQUIRED': return 'FACEBOOK_PROFILE_EMAIL_MISSING';
    case 'OAUTH_EMAIL_UNVERIFIED': return 'FACEBOOK_PROFILE_EMAIL_MISSING';
    case 'OAUTH_ACCOUNT_CONFLICT': return 'FACEBOOK_ACCOUNT_LINK_FAILED';
    case 'OAUTH_SESSION_FAILED':
    case 'ASYNC_OPERATION_TIMEOUT': return 'FACEBOOK_SESSION_SAVE_FAILED';
    case '23505': return 'FACEBOOK_USER_CREATE_FAILED';
    default: return 'FACEBOOK_CALLBACK_FAILED';
  }
};

const facebookOAuthFailureQueryReason = (error) => {
  switch (error?.code) {
    case 'OAUTH_ACCOUNT_LOCKED': return 'account_locked';
    case 'OAUTH_ACCOUNT_DEACTIVATED': return 'account_deactivated';
    case 'OAUTH_EMAIL_REQUIRED': return 'profile_missing_email';
    case 'OAUTH_EMAIL_UNVERIFIED': return 'profile_missing_email';
    case 'OAUTH_ACCOUNT_CONFLICT': return 'account_link_failed';
    case 'OAUTH_SESSION_FAILED':
    case 'ASYNC_OPERATION_TIMEOUT': return 'session_save_failed';
    case '23505': return 'user_create_failed';
    default: return 'callback_failed';
  }
};

const loginPassportRequest = (req, user) => new Promise((resolve, reject) => {
  if (typeof req.login !== 'function') {
    req.user = user;
    resolve();
    return;
  }
  req.login(user, { session: false }, (error) => (error ? reject(error) : resolve()));
});

export const googleOAuthCallback = async (req, res) => {
  const guestCartSessionId = req.session?.cartSessionId || null;
  const ipAddress = req.clientIp;
  const userAgent = req.clientUa;
  let client = null;
  let sessionToken = null;
  let transactionCommitted = false;

  try {
    console.info('GOOGLE_CALLBACK_RECEIVED', { has_provider_profile: Boolean(req.oauthUser) });
    if (!req.oauthUser?.email) console.warn('GOOGLE_PROFILE_EMAIL_MISSING');
    if (req.oauthUser?.email && req.oauthUser.emailVerified === false) console.warn('GOOGLE_EMAIL_NOT_VERIFIED');
    client = await pool.connect();
    await client.query('BEGIN');

    console.info('GOOGLE_USER_LINK_START');
    const { user } = await linkOrCreateOAuthUser(client, req.oauthUser);
    console.info('GOOGLE_USER_LINK_SUCCESS', { user_id_present: Boolean(user?.id), role: user?.role || null });
    console.info('GOOGLE_SESSION_SAVE_START');
    sessionToken = await persistSession(client, user, ipAddress, userAgent);
    if (!sessionToken) throw Object.assign(new Error('Account locked'), { code: 'OAUTH_ACCOUNT_LOCKED' });

    await client.query('COMMIT');
    transactionCommitted = true;

    await prepareAuthenticatedSession(req, user, sessionToken, { strict: true });
    console.info('GOOGLE_SESSION_SAVE_SUCCESS');

    if (guestCartSessionId) {
      try {
        await mergeGuestCartIntoUserCart(guestCartSessionId, user.id);
      } catch (cartMergeError) {
        console.warn('Unable to merge guest cart during Google login:', sanitizeDatabaseError(cartMergeError));
      }
    }

    void logActivity({
      userId: user.id,
      action: 'oauth_login',
      details: { provider: 'google' },
      ipAddress,
      userAgent,
    }).catch((activityError) => {
      console.warn('Unable to record Google login activity:', sanitizeDatabaseError(activityError));
    });

    console.info('GOOGLE_FRONTEND_REDIRECT', { target: '/#/oauth-callback' });
    return redirectOAuthResult(res, 'google');
  } catch (error) {
    if (client && !transactionCommitted) {
      try {
        await client.query('ROLLBACK');
      } catch {}
    }

    if (sessionToken) {
      const tokenHash = hashToken(sessionToken);
      await pool.query(
        'UPDATE sessions SET is_active = false WHERE token_hash = $1',
        [tokenHash]
      ).catch(() => {});

      if (req.session?.auth?.tokenHash === tokenHash) {
        delete req.session.auth;
        await saveRequestSession(req).catch(() => {});
      }
    }

    const failureReason = googleOAuthFailureQueryReason(error);
    console.error('GOOGLE_CALLBACK_FAILED', {
      reason_code: googleOAuthFailureReason(error),
      database_code: String(error?.code || 'GOOGLE_OAUTH_FAILED').slice(0, 80),
    });
    return redirectOAuthResult(res, 'google', failureReason);
  } finally {
    client?.release();
  }
};

export const facebookOAuthCallback = async (req, res) => {
  const guestCartSessionId = req.session?.cartSessionId || null;
  const ipAddress = req.clientIp;
  const userAgent = req.clientUa;
  let client = null;
  let sessionToken = null;
  let transactionCommitted = false;

  try {
    console.info('FACEBOOK_CALLBACK_RECEIVED', { has_provider_profile: Boolean(req.oauthUser) });
    if (!req.oauthUser?.email) console.warn('FACEBOOK_PROFILE_EMAIL_MISSING');

    client = await pool.connect();
    await client.query('BEGIN');

    console.info('FACEBOOK_CUSTOMER_SETUP_START');
    console.info('FACEBOOK_USER_LINK_START');
    const { user, created, linked } = await linkOrCreateOAuthUser(client, req.oauthUser, {
      onCreateStart: () => console.info('FACEBOOK_USER_CREATE_START'),
    });
    if (created) console.info('FACEBOOK_USER_CREATE_SUCCESS', { user_id_present: Boolean(user?.id) });
    if (linked || !created) console.info('FACEBOOK_USER_LINK_SUCCESS', { user_id_present: Boolean(user?.id) });
    console.info('FACEBOOK_CUSTOMER_SETUP_SUCCESS', {
      user_id_present: Boolean(user?.id),
      role: user?.role || null,
    });

    console.info('FACEBOOK_SESSION_SAVE_START');
    sessionToken = await persistSession(client, user, ipAddress, userAgent);
    if (!sessionToken) throw Object.assign(new Error('Account locked'), { code: 'OAUTH_ACCOUNT_LOCKED' });
    await client.query('COMMIT');
    transactionCommitted = true;

    await loginPassportRequest(req, user);
    await prepareAuthenticatedSession(req, user, sessionToken, { strict: true });
    console.info('FACEBOOK_SESSION_SAVE_SUCCESS');

    if (guestCartSessionId) {
      try {
        await mergeGuestCartIntoUserCart(guestCartSessionId, user.id);
      } catch (cartMergeError) {
        console.warn('Unable to merge guest cart during Facebook login:', sanitizeDatabaseError(cartMergeError));
      }
    }

    void logActivity({
      userId: user.id,
      action: 'oauth_login',
      details: { provider: 'facebook' },
      ipAddress,
      userAgent,
    }).catch((activityError) => {
      console.warn('Unable to record Facebook login activity:', sanitizeDatabaseError(activityError));
    });

    console.info('FACEBOOK_FRONTEND_REDIRECT', { target: '/#/oauth-callback' });
    return redirectOAuthResult(res, 'facebook');
  } catch (error) {
    if (client && !transactionCommitted) {
      try {
        await client.query('ROLLBACK');
      } catch {}
    }

    if (sessionToken) {
      const tokenHash = hashToken(sessionToken);
      await pool.query(
        'UPDATE sessions SET is_active = false WHERE token_hash = $1',
        [tokenHash]
      ).catch(() => {});

      if (req.session?.auth?.tokenHash === tokenHash) {
        delete req.session.auth;
        await saveRequestSession(req).catch(() => {});
      }
    }

    const failureReason = facebookOAuthFailureQueryReason(error);
    console.error('FACEBOOK_CALLBACK_FAILED', {
      reason_code: facebookOAuthFailureReason(error),
      database_code: String(error?.code || 'FACEBOOK_OAUTH_FAILED').slice(0, 80),
    });
    return redirectOAuthResult(res, 'facebook', failureReason);
  } finally {
    client?.release();
  }
};

// Legacy provider callback. Google uses googleOAuthCallback above so its
// verified identity is linked through user_oauth_accounts and its application
// session is established before redirecting to the frontend.
export const oauthCallback = async (req, res) => {
  try {
    const { provider, id: oauthId, email, name, avatar } = req.oauthUser;
    const ip = req.clientIp;
    const ua = req.clientUa;
    const frontendUrl = resolveFrontendOrigin();
    const redirectToLoginError = (errorCode) => res.redirect(`${frontendUrl}/#/login?error=${encodeURIComponent(errorCode)}`);

    if (!email) {
      return redirectToLoginError('oauth_missing_email');
    }

    let result = await pool.query('SELECT * FROM users WHERE oauth_provider = $1 AND oauth_id = $2', [provider, oauthId]);
    let user;

    if (result.rows.length > 0) {
      user = result.rows[0];
      if (!user.is_active) {
        return redirectToLoginError('account_deactivated');
      }
      await pool.query('UPDATE users SET last_login = NOW() WHERE id = $1', [user.id]);
    } else {
      result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
      if (result.rows.length > 0) {
        user = result.rows[0];
        if (!user.is_active) {
          return redirectToLoginError('account_deactivated');
        }
        await pool.query(
          'UPDATE users SET oauth_provider = $1, oauth_id = $2, avatar = COALESCE(avatar, $3), email_verified = true, last_login = NOW() WHERE id = $4',
          [provider, oauthId, avatar, user.id]
        );
      } else {
        const newUser = await pool.query(
          `INSERT INTO users (name, email, oauth_provider, oauth_id, avatar, role, email_verified, last_login)
           VALUES ($1, $2, $3, $4, $5, 'customer', true, NOW()) RETURNING *`,
          [name, email, provider, oauthId, avatar]
        );
        user = newUser.rows[0];
      }
    }

    // Security: Use a short-lived opaque code instead of passing JWT directly in URL.
    // The frontend exchanges this code for a JWT via POST /auth/exchange-code.
    const oauthCode = crypto.randomBytes(32).toString('hex');
    const codeHash = crypto.createHash('sha256').update(oauthCode).digest('hex');
    await pool.query(
      `INSERT INTO oauth_codes (user_id, code_hash, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 minutes')`,
      [user.id, codeHash, ip, ua]
    );

    await logActivity({ userId: user.id, action: 'oauth_login', details: { provider }, ipAddress: ip, userAgent: ua });

    // Only pass opaque code in URL; never expose JWT or PII in query params.
    res.redirect(`${frontendUrl}/#/oauth-callback?code=${oauthCode}`);
  } catch (error) {
    console.error('OAuth callback error:', sanitizeDatabaseError(error));
    const frontendUrl = resolveFrontendOrigin();
    res.redirect(`${frontendUrl}/#/login?error=${encodeURIComponent('oauth_failed')}`);
  }
};

// ─── EXCHANGE OAUTH CODE FOR TOKEN ─────────────────────────────────
export const exchangeOAuthCode = async (req, res) => {
  const { code } = req.body;
  const ip = req.clientIp;
  const ua = req.clientUa;

  try {
    if (!code) return res.status(400).json({ message: 'Code is required' });

    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const result = await pool.query(
      `UPDATE oauth_codes
          SET used = true
        WHERE code_hash = $1
          AND expires_at > NOW()
          AND used = false
        RETURNING user_id`,
      [codeHash]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ message: 'Invalid or expired code' });
    }

    const userId = result.rows[0].user_id;

    // Fetch user
    const userResult = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    const user = userResult.rows[0];
    if (loginLockResponse(res, user)) return;
    const token = await persistSession(pool, user, ip, ua);
    if (!token) return invalidCredentials(res);

    await prepareAuthenticatedSession(req, user, token);

    res.json({ user: policyUser(sanitizeUser(user), await securityPolicy.get()) });
  } catch (error) {
    console.error('Exchange OAuth code error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── SESSIONS ──────────────────────────────────────────────────────
export const getActiveSessions = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, ip_address, user_agent, created_at, last_active FROM sessions WHERE user_id = $1 AND is_active = true AND expires_at > NOW() ORDER BY last_active DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Get sessions error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

export const revokeSession = async (req, res) => {
  try {
    await pool.query('UPDATE sessions SET is_active = false WHERE id = $1 AND user_id = $2', [req.params.sessionId, req.user.id]);
    res.json({ message: 'Session revoked' });
  } catch (error) {
    console.error('Revoke session error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── ACTIVITY LOGS (admin) ─────────────────────────────────────────
export const getActivityLogs = async (req, res) => {
  const { userId, action, entityType, startDate, endDate, search } = req.query;
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const offset = (page - 1) * limit;

  try {
    const unifiedCte = unifiedAuditCte;
    const filters = ['1=1'];
    const params = [];
    if (userId) { params.push(userId); filters.push(`ul.actor_user_id = $${params.length}`); }
    if (action) { params.push(`%${action}%`); filters.push(`ul.action ILIKE $${params.length}`); }
    if (entityType) { params.push(entityType); filters.push(`ul.entity_type = $${params.length}`); }
    if (startDate) { params.push(startDate); filters.push(`ul.created_at >= $${params.length}::timestamptz`); }
    if (endDate) { params.push(endDate); filters.push(`ul.created_at < ($${params.length}::date + INTERVAL '1 day')`); }
    if (search) {
      params.push(`%${search}%`);
      filters.push(`(ul.action ILIKE $${params.length} OR ul.entity_type ILIKE $${params.length} OR ul.entity_id ILIKE $${params.length})`);
    }
    const where = filters.join(' AND ');
    const dataParams = [...params, limit, offset];
    const result = await pool.query(
      `${unifiedCte}
       SELECT ul.unified_id AS id, ul.source, ul.actor_user_id AS user_id, ul.action,
              ul.entity_type, ul.entity_id, ul.ip_address, ul.user_agent, ul.before_data,
              ul.after_data, ul.metadata AS details, ul.created_at,
              u.name AS user_name, u.email AS user_email
       FROM unified_logs ul
       LEFT JOIN users u ON u.id = ul.actor_user_id
       WHERE ${where}
       ORDER BY ul.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      dataParams
    );
    const countResult = await pool.query(
      `${unifiedCte} SELECT COUNT(*) FROM unified_logs ul WHERE ${where}`,
      params
    );
    const total = Number.parseInt(countResult.rows[0].count, 10);
    res.json({ logs: result.rows.map(row => presentAuditRecord(row)), total, page, totalPages: Math.ceil(total / limit) });
  } catch (error) {
    console.error('Get activity logs error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Server error' });
  }
};

// ─── DELETE ACCOUNT (Right to be Forgotten - RA 10173 §18) ─────────
export const deleteAccountHandler = async (req, res) => {
  const userId = req.user.id;
  const { password, confirmation } = req.body;
  const ip = req.clientIp;
  const ua = req.clientUa;
  let client = null;

  try {
    if (confirmation !== 'DELETE') {
      return res.status(400).json({ message: 'Type DELETE to confirm account deletion' });
    }
    // Security: Require password confirmation before account deletion
    client = await pool.connect();
    await client.query('BEGIN');
    const userResult = await client.query(
      `SELECT password_hash, oauth_provider, email, is_active, is_deleted
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [userId]
    );
    if (userResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'User not found' });
    }

    const user = userResult.rows[0];
    if (!user.is_active || user.is_deleted) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'This account is already unavailable.' });
    }
    // Password-based accounts must confirm password; OAuth-only accounts skip
    if (user.password_hash && user.password_hash !== 'DELETED') {
      if (!password) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Password is required to delete your account' });
      }
      const isValid = await bcrypt.compare(password, user.password_hash);
      if (!isValid) {
        await client.query('ROLLBACK');
        return res.status(401).json({ message: 'Incorrect password' });
      }
    } else {
      const authenticatedAt = Number(req.session?.auth?.authenticatedAt || 0);
      const hasRecentProviderSession = authenticatedAt > 0
        && Date.now() - authenticatedAt <= OAUTH_DELETION_REAUTH_WINDOW_MS;

      if (!user.oauth_provider || !hasRecentProviderSession) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          message: 'Sign in again with your linked provider before deleting this account.',
          code: 'OAUTH_REAUTH_REQUIRED',
        });
      }
    }

    const unfinished = await client.query(`SELECT o.id FROM orders o WHERE o.user_id=$1 AND (
      COALESCE(o.status::text,'') <> ALL($2::text[])
      OR COALESCE(o.payment_status::text,'') <> ALL(CASE WHEN o.status::text IN ('cancelled','failed') THEN $4::text[] ELSE $3::text[] END)
      OR EXISTS (SELECT 1 FROM payments p WHERE p.order_id=o.id AND COALESCE(p.status::text,'') <> ALL($5::text[]))
    ) LIMIT 1`, [userId,
      ['delivered', 'cancelled', 'failed', 'refunded', 'partially_refunded', 'return_rejected'],
      ['paid', 'refunded', 'partially_refunded'],
      ['cancelled', 'failed', 'refunded'],
      ['paid', 'cancelled', 'failed', 'refunded', 'partially_refunded']]);
    if (unfinished.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ code: 'ACCOUNT_HAS_UNFINISHED_ORDERS', message: 'You cannot delete your account while you have unfinished orders. Complete all orders and payments before deleting your account.' });
    }

    // Anonymize account data while retaining records covered by the approved
    // transaction-retention policy.
    // Remove non-transactional personal/authentication data while retaining
    // financial and operational records against the anonymized user row.
    await client.query('DELETE FROM user_oauth_accounts WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM oauth_codes WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM phone_verifications WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM addresses WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM carts WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM wishlists WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM notifications WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM device_history WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_permissions WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM login_attempts WHERE LOWER(email) = LOWER($1)', [user.email]);
    await client.query(
      `UPDATE support_tickets
       SET name = 'Deleted User',
           email = CONCAT('deleted_', $1::text, '@removed.local'),
           updated_at = NOW()
       WHERE user_id = $1`,
      [userId]
    );

    await client.query(
      `UPDATE users SET
         name = 'Deleted User',
         email = CONCAT('deleted_', id, '@removed.local'),
         phone = NULL,
         avatar = NULL,
         password_hash = 'DELETED',
         oauth_provider = NULL,
         oauth_id = NULL,
         is_active = false,
         is_deleted = true,
         email_verified = false,
         two_factor_enabled = false,
         two_factor_secret = NULL,
         two_factor_recovery_hashes = '[]'::jsonb,
         password_reset_token = NULL,
         password_reset_expires = NULL,
         email_verification_token = NULL,
         email_verification_expires = NULL,
         pending_email = NULL,
         email_change_token = NULL,
         email_change_expires = NULL,
         failed_login_attempts = 0,
         locked_until = NULL,
         updated_at = NOW()
       WHERE id = $1`,
      [userId]
    );

    await client.query('UPDATE sessions SET is_active = false WHERE user_id = $1', [userId]);
    await client.query('COMMIT');

    await logActivity({ userId, action: 'account_deleted', entityType: 'user', entityId: userId, ipAddress: ip, userAgent: ua });

    if (req.session) {
      await new Promise((resolve) => req.session.destroy(() => resolve()));
    }

    res.clearCookie('twm.sid', {
      httpOnly: true,
      sameSite: getSessionCookieSameSite(),
      secure: isSessionCookieSecure(),
      path: '/',
    });

    res.json({ message: 'Account deleted and personal data anonymized per RA 10173' });
  } catch (error) {
    try {
      await client?.query('ROLLBACK');
    } catch {}
    console.error('Delete account error:', sanitizeDatabaseError(error));
    res.status(500).json({
      message: 'We could not delete your account. No account changes were saved.',
      code: 'ACCOUNT_DELETION_FAILED',
    });
  } finally {
    client?.release();
  }
};

// ─── RESEND EMAIL VERIFICATION ─────────────────────────────────────

export const verifyEmailToken = async (req, res) => {
  const { token } = req.validatedData || req.body;
  const ipAddress = req.clientIp;
  const userAgent = req.clientUa;
  const guestCartSessionId = req.session?.cartSessionId || null;
  let requestTimedOut = false;

  res.setTimeout(VERIFICATION_RESPONSE_TIMEOUT_MS, () => {
    requestTimedOut = true;
    if (res.headersSent || res.writableEnded) return;

    res.status(503).json({
      success: false,
      message: 'Verification is taking longer than expected. Please try again.',
      code: 'VERIFICATION_TIMEOUT',
    });
  });

  const sendResponse = (status, payload) => {
    if (requestTimedOut || res.headersSent || res.writableEnded) return false;
    const message = String(payload?.message || '').trim() || 'Verification request completed.';
    const success = typeof payload?.success === 'boolean'
      ? payload.success
      : status >= 200 && status < 300;

    res.status(status).json({
      ...payload,
      success,
      message,
    });
    return true;
  };

  if (!token) {
    return sendResponse(400, {
      message: 'Verification token is required.',
      code: 'VERIFICATION_TOKEN_REQUIRED',
    });
  }

  const normalizedToken = String(token).trim();
  const tokenHash = hashToken(normalizedToken);
  let client = null;

  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${VERIFICATION_LOCK_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${VERIFICATION_STATEMENT_TIMEOUT_MS}ms'`);

    const result = await client.query(
      `SELECT id, name, email, role, phone, avatar, store_credit, is_active,
              two_factor_enabled, oauth_provider, last_login, email_verified,
              email_verification_expires, locked_until, login_lock_stage, login_security_locked_at
       FROM users
       WHERE email_verification_token = $1
       FOR UPDATE`,
      [tokenHash]
    );

    if (result.rows.length === 0) {
      const usedTokenResult = await client.query(
        `SELECT id, email_verified
         FROM users
         WHERE last_email_verification_token = $1
           AND last_email_verification_at > NOW() - make_interval(hours => $2)
         LIMIT 1`,
        [tokenHash, VERIFIED_TOKEN_LOOKBACK_HOURS]
      );

      await client.query('ROLLBACK');

      if (usedTokenResult.rows.length > 0 && usedTokenResult.rows[0].email_verified) {
        return sendResponse(200, {
          success: true,
          message: 'This email is already verified. Please log in to continue.',
          code: 'VERIFICATION_TOKEN_USED',
          alreadyVerified: true,
        });
      }

      return sendResponse(400, {
        success: false,
        message: 'This verification link is invalid. Please request a new one.',
        code: 'VERIFICATION_TOKEN_INVALID',
      });
    }

    const user = result.rows[0];

    if (!user.is_active) {
      await client.query('ROLLBACK');
      return sendResponse(403, {
        success: false,
        message: 'Your account is currently unavailable. Please contact support.',
        code: 'ACCOUNT_UNAVAILABLE',
      });
    }

    const expiresAt = user.email_verification_expires ? new Date(user.email_verification_expires) : null;
    const tokenIsExpired = !expiresAt || expiresAt <= new Date();

    if (user.email_verified) {
      await client.query(
        `UPDATE users
         SET email_verification_token = NULL,
             email_verification_expires = NULL,
             last_email_verification_token = $2,
             last_email_verification_at = COALESCE(last_email_verification_at, NOW())
         WHERE id = $1
         RETURNING id`,
        [user.id, tokenHash]
      );

      await client.query('COMMIT');

      return sendResponse(200, {
        success: true,
        message: 'This email is already verified. Please log in to continue.',
        code: 'VERIFICATION_ALREADY_VERIFIED',
        alreadyVerified: true,
      });
    }

    if (tokenIsExpired) {
      await client.query(
        'UPDATE users SET email_verification_token = NULL, email_verification_expires = NULL WHERE id = $1',
        [user.id]
      );
      await client.query('COMMIT');
      return sendResponse(410, {
        success: false,
        message: 'This verification link has expired. Request a new verification email to continue.',
        code: 'VERIFICATION_TOKEN_EXPIRED',
        requiresResend: true,
        expiresInMinutes: EMAIL_VERIFICATION_WINDOW_MINUTES,
        email: user.email,
      });
    }

    const checkedAt = Date.now();
    if (loginLock(user, checkedAt)) {
      await client.query('ROLLBACK');
      return loginLockResponse(res, user, checkedAt);
    }

    const updatedUserResult = await client.query(
      `UPDATE users
       SET email_verified = true,
           email_verification_token = NULL,
           email_verification_expires = NULL,
           last_email_verification_token = $2,
           last_email_verification_at = NOW(),
           last_login = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *`,
      [user.id, tokenHash]
    );

    const updatedUser = updatedUserResult.rows[0];
    const sessionToken = await persistSession(client, updatedUser, ipAddress, userAgent);
    if (!sessionToken) {
      await client.query('ROLLBACK');
      return invalidCredentials(res);
    }

    await client.query('COMMIT');
    await prepareAuthenticatedSession(req, updatedUser, sessionToken);

    queuePostVerificationTasks({
      userId: updatedUser.id,
      guestCartSessionId,
      ipAddress,
      userAgent,
      activityAction: 'email_verified',
    });

    return sendResponse(200, {
      success: true,
      message: 'Email verified successfully. Logging you in...',
      user: policyUser(sanitizeUser(updatedUser), await securityPolicy.get()),
      redirectTo: getPostVerificationRedirectPath(updatedUser),
      authenticated: true,
      autoLogin: true,
      alreadyVerified: false,
    });
  } catch (err) {
    try {
      if (client) {
        await client.query('ROLLBACK');
      }
    } catch {}

    console.error('Verify email error:', sanitizeDatabaseError(err));

    if (requestTimedOut || res.headersSent || res.writableEnded) {
      return;
    }

    if (isTransientVerificationDbError(err)) {
      return sendResponse(503, {
        success: false,
        message: 'Verification is taking longer than expected. Please try again.',
        code: 'VERIFICATION_TEMPORARY_FAILURE',
      });
    }

    return sendResponse(500, {
      success: false,
      message: 'We could not verify your account right now. Please try again.',
      code: 'VERIFICATION_FAILED',
    });
  } finally {
    if (client) {
      client.release();
    }
  }
};


export const exportUserData = async (req, res) => {
  const userId = req.user.id;

  try {
    // Gather all user data
    const userResult = await pool.query(
      `SELECT id, name, email, phone, role, avatar, store_credit, is_active, email_verified, 
              consent_given_at, age_confirmed_at, created_at, last_login, oauth_provider
       FROM users WHERE id = $1`, [userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    const userData = userResult.rows[0];

    // Orders
    const ordersResult = await pool.query(
      `SELECT id, status, total_amount, shipping_address, shipping_method, payment_method, created_at, updated_at
       FROM orders WHERE user_id = $1 ORDER BY created_at DESC`, [userId]
    );

    // Addresses
    const addressResult = await pool.query(
      `SELECT recipient_name, street, city, state, postal_code, phone, is_default, created_at
       FROM addresses WHERE user_id = $1`, [userId]
    );

    // Activity logs
    const activityResult = await pool.query(
      `SELECT action, details, ip_address, created_at
       FROM activity_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`, [userId]
    );

    // Reviews
    let reviewsData = [];
    try {
      const reviewsResult = await pool.query(
        `SELECT product_id, rating, comment, created_at
         FROM reviews WHERE user_id = $1 ORDER BY created_at DESC`, [userId]
      );
      reviewsData = reviewsResult.rows;
    } catch { /* reviews table may not exist */ }

    const exportData = {
      exported_at: new Date().toISOString(),
      legal_basis: 'RA 10173 §18 - Right to Data Portability',
      personal_information: userData,
      orders: ordersResult.rows,
      addresses: addressResult.rows,
      activity_logs: activityResult.rows,
      reviews: reviewsData,
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="10thwest-data-export-${userId}-${Date.now()}.json"`);
    res.json(exportData);
  } catch (error) {
    console.error('Data export error:', sanitizeDatabaseError(error));
    res.status(500).json({ message: 'Failed to export data' });
  }
};

export const resendVerification = async (req, res) => {
  const { email } = req.validatedData || req.body;
  const genericMessage = 'Verification email request accepted.';
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  let user = null;
  let reservationAt = null;
  let previousSentAt = null;

  console.info('RESEND_VERIFICATION_START', { request_id: requestId });

  try {
    const useRestFallback = shouldUseDatabaseReadFallback();
    const readStartedAt = Date.now();

    if (useRestFallback) {
      user = await getUserFromSupabaseRestByEmail(email);
    } else {
      user = (await pool.query(
        `SELECT id, name, email, email_verified, email_verification_sent_at
         FROM users
         WHERE email = $1`,
        [email]
      )).rows[0];
    }
    console.info('RESEND_VERIFICATION_DB_READ_DONE', {
      request_id: requestId,
      user_id: user?.id || null,
      duration_ms: Date.now() - readStartedAt,
    });

    if (!user || user.email_verified) {
      console.info('RESEND_VERIFICATION_DONE', {
        request_id: requestId,
        outcome: 'generic_accepted',
        duration_ms: Date.now() - startedAt,
      });
      return res.status(202).json({ message: genericMessage });
    }

    previousSentAt = user.email_verification_sent_at || null;
    const lastSubmittedAt = previousSentAt
      ? new Date(previousSentAt).getTime()
      : 0;
    const secondsSinceSubmission = lastSubmittedAt
      ? Math.floor((Date.now() - lastSubmittedAt) / 1000)
      : Number.POSITIVE_INFINITY;
    if (secondsSinceSubmission < VERIFICATION_RESEND_COOLDOWN_SECONDS) {
      const retryAfter = Math.max(1, VERIFICATION_RESEND_COOLDOWN_SECONDS - secondsSinceSubmission);
      res.set?.('Retry-After', String(retryAfter));
      console.info('RESEND_VERIFICATION_DONE', {
        request_id: requestId,
        user_id: user.id,
        outcome: 'cooldown',
        duration_ms: Date.now() - startedAt,
      });
      return res.status(429).json({
        message: `Please wait ${retryAfter} seconds before requesting another verification email.`,
        code: 'VERIFICATION_RESEND_COOLDOWN',
        retryAfter,
      });
    }

    // Atomically reserve the cooldown without opening a transaction. The previous
    // verification token remains valid while the provider request is in flight.
    reservationAt = new Date();
    if (!useRestFallback) {
      const reservation = await pool.query(
        `UPDATE users
         SET email_verification_sent_at = $1
         WHERE id = $2
           AND email_verified = false
           AND (
             email_verification_sent_at IS NULL
             OR email_verification_sent_at <= NOW() - ($3 * INTERVAL '1 second')
           )
         RETURNING id`,
        [reservationAt, user.id, VERIFICATION_RESEND_COOLDOWN_SECONDS]
      );

      if (reservation.rows.length === 0) {
        res.set?.('Retry-After', String(VERIFICATION_RESEND_COOLDOWN_SECONDS));
        console.info('RESEND_VERIFICATION_DONE', {
          request_id: requestId,
          user_id: user.id,
          outcome: 'concurrent_cooldown',
          duration_ms: Date.now() - startedAt,
        });
        return res.status(429).json({
          message: `Please wait ${VERIFICATION_RESEND_COOLDOWN_SECONDS} seconds before requesting another verification email.`,
          code: 'VERIFICATION_RESEND_COOLDOWN',
          retryAfter: VERIFICATION_RESEND_COOLDOWN_SECONDS,
        });
      }
    }

    const verificationToken = createVerificationToken();
    console.info('RESEND_VERIFICATION_PROVIDER_START', {
      request_id: requestId,
      user_id: user.id,
    });
    const emailResult = await sendVerificationEmail({
      email: user.email,
      name: user.name,
      verificationUrl: buildVerificationUrl(verificationToken.token),
      expiresInMinutes: EMAIL_VERIFICATION_WINDOW_MINUTES,
      requestId,
      userId: user.id,
    });

    if (!emailResult.accepted) {
      if (!useRestFallback && reservationAt) {
        await pool.query(
          `UPDATE users
           SET email_verification_sent_at = $1
           WHERE id = $2 AND email_verification_sent_at = $3`,
          [previousSentAt, user.id, reservationAt]
        );
      }
      console.warn('RESEND_VERIFICATION_PROVIDER_FAILED', {
        request_id: requestId,
        user_id: user.id,
        provider: emailResult.provider,
        code: emailResult.code,
      });
      console.info('RESEND_VERIFICATION_DONE', {
        request_id: requestId,
        user_id: user.id,
        outcome: 'provider_failed',
        duration_ms: Date.now() - startedAt,
      });
      return res.status(503).json({
        message: 'We could not send the verification email right now. Please try again shortly.',
        code: 'VERIFICATION_EMAIL_FAILED',
      });
    }
    console.info('RESEND_VERIFICATION_PROVIDER_SUCCESS', {
      request_id: requestId,
      user_id: user.id,
      provider: emailResult.provider,
      message_id_present: Boolean(emailResult.messageId),
    });

    if (useRestFallback) {
      await updateUserViaSupabaseRest(user.id, {
        email_verification_token: verificationToken.tokenHash,
        email_verification_expires: verificationToken.expiresAt.toISOString(),
        email_verification_sent_at: new Date().toISOString(),
      });
    } else {
      await pool.query(
        `UPDATE users
         SET email_verification_token = $1,
             email_verification_expires = $2
         WHERE id = $3
           AND email_verified = false
           AND email_verification_sent_at = $4`,
        [verificationToken.tokenHash, verificationToken.expiresAt, user.id, reservationAt]
      );
    }

    console.info('RESEND_VERIFICATION_DONE', {
      request_id: requestId,
      user_id: user.id,
      outcome: 'submitted',
      duration_ms: Date.now() - startedAt,
    });
    return res.status(202).json({
      message: genericMessage,
      expiresInMinutes: EMAIL_VERIFICATION_WINDOW_MINUTES,
      verification_email_submitted: true,
    });
  } catch (err) {
    console.error('Resend verification error:', {
      request_id: requestId,
      user_id: user?.id || null,
      error: sanitizeDatabaseError(err),
    });
    console.info('RESEND_VERIFICATION_DONE', {
      request_id: requestId,
      user_id: user?.id || null,
      outcome: 'database_failed',
      duration_ms: Date.now() - startedAt,
    });
    if (isDatabaseConnectivityError(err)) {
      return res.status(503).json({
        message: DATABASE_UNAVAILABLE_MESSAGE,
        code: 'DATABASE_UNAVAILABLE',
      });
    }
    return res.status(500).json({
      message: 'We could not prepare a new verification email. Your previous link remains valid.',
      code: 'VERIFICATION_PREPARATION_FAILED',
    });
  }
};
