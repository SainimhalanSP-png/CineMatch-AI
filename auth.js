// Accounts, sessions, monthly token allowance and Creem billing.
//
// Everything here is wired into server.js through installAccounts(app) and a
// couple of small helpers. Model calls are metered by wrapping each GoogleGenAI
// client (see meterClient), so individual routes don't need to know about
// billing at all.

import crypto from 'crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { AsyncLocalStorage } from 'async_hooks';
import { Firestore } from '@google-cloud/firestore';
import { db, Users } from './models.js';

const BillingEvents = db.collection('billingEvents');

const COOKIE = 'cm_session';
const SESSION_DAYS = 7;
const FREE_TOKENS = Number(process.env.FREE_MONTHLY_TOKENS || 50000);
const PRO_TOKENS = Number(process.env.PRO_MONTHLY_TOKENS || 2000000);
const PRO_PRICE_USD = Number(process.env.PRO_PRICE_USD || 12);
// Guests get a small one-off taste so people can try the studio before signing up.
const GUEST_TOKENS = Number(process.env.GUEST_TOKENS || 10000);
const GUEST_DAYS = 2;
const GUESTS_PER_IP_PER_DAY = Number(process.env.GUESTS_PER_IP_PER_DAY || 3);
const GUEST_DOMAIN = '@guest.cinematch';
export const isGuestEmail = (email) => String(email || '').endsWith(GUEST_DOMAIN);
const LEGACY_OWNER = (process.env.LEGACY_OWNER_EMAIL || '').trim().toLowerCase();

// Calls that don't report token usage are charged a fixed amount.
export const FLAT_COST = {
    veo: Number(process.env.COST_VEO_TOKENS || 25000),
    lyria: Number(process.env.COST_LYRIA_TOKENS || 6000),
    image: Number(process.env.COST_IMAGE_TOKENS || 3000)
};

let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    JWT_SECRET = crypto.randomBytes(32).toString('hex');
    console.warn('JWT_SECRET is not set. Using a temporary secret, so sessions end when the server restarts.');
}

export const requestContext = new AsyncLocalStorage();

export class QuotaExceededError extends Error {
    constructor(usage) {
        super('Monthly token allowance used up.');
        this.code = 'QUOTA_EXCEEDED';
        this.usage = usage;
    }
}

// ---------- helpers ----------

const currentPeriod = () => new Date().toISOString().slice(0, 7); // "2026-12"

function normalEmail(v) {
    return String(v || '').trim().toLowerCase().slice(0, 320);
}

function parseCookies(header = '') {
    const out = {};
    for (const part of header.split(';')) {
        const i = part.indexOf('=');
        if (i < 0) continue;
        const k = part.slice(0, i).trim();
        if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
}

function isHttps(req) {
    return req.secure || String(req.headers['x-forwarded-proto'] || '').startsWith('https');
}

function setSession(req, res, user) {
    const days = user.guest ? GUEST_DAYS : SESSION_DAYS;
    const token = jwt.sign({ sub: user.email }, JWT_SECRET, { expiresIn: `${days}d` });
    const parts = [
        `${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
        `Max-Age=${days * 86400}`
    ];
    if (isHttps(req)) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSession(res) {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function readSession(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    try {
        return jwt.verify(token, JWT_SECRET).sub || null;
    } catch {
        return null;
    }
}

function isPro(u) {
    if (!u?.subscriptionStatus) return false;
    const end = u.currentPeriodEnd ? Date.parse(u.currentPeriodEnd) : 0;
    if (['active', 'trialing', 'paid'].includes(u.subscriptionStatus)) return true;
    // Cancelled subscriptions keep working until the paid period runs out.
    if (['canceled', 'scheduled_cancel'].includes(u.subscriptionStatus)) return end > Date.now();
    return false;
}

function usageOf(u) {
    const period = currentPeriod();
    const used = u?.usagePeriod === period ? Number(u.tokensUsed || 0) : 0;
    if (u?.guest) {
        // One-off allowance: a guest's usage never resets with the month.
        const spent = Number(u.tokensUsed || 0);
        return { period, used: spent, limit: GUEST_TOKENS, remaining: Math.max(0, GUEST_TOKENS - spent), plan: 'guest' };
    }
    const pro = isPro(u);
    const limit = pro ? PRO_TOKENS : FREE_TOKENS;
    return { period, used, limit, remaining: Math.max(0, limit - used), plan: pro ? 'pro' : 'free' };
}

function publicUser(u) {
    return {
        email: u.guest ? null : u.email,
        guest: Boolean(u.guest),
        name: u.guest ? 'Guest' : (u.name || u.email.split('@')[0]),
        createdAt: u.createdAt,
        plan: usageOf(u).plan,
        subscriptionStatus: u.subscriptionStatus || null,
        currentPeriodEnd: u.currentPeriodEnd || null,
        hasBillingPortal: Boolean(u.creemCustomerId && u.subscriptionStatus)
    };
}

// Records written before accounts existed have no ownerId. They stay visible
// to the account named in LEGACY_OWNER_EMAIL so nothing old is lost.
export function canSee(record, user) {
    if (!record || !user) return false;
    if (record.ownerId) return record.ownerId === user.email;
    return Boolean(LEGACY_OWNER) && user.email === LEGACY_OWNER;
}

export function seesLegacy(user) {
    return Boolean(LEGACY_OWNER) && user?.email === LEGACY_OWNER;
}

// ---------- metering ----------

async function loadContext(email) {
    const snap = await Users.doc(email).get();
    const data = snap.exists ? snap.data() : { email };
    return { email, user: data, usage: usageOf(data), quotaHit: false };
}

function assertQuota(ctx) {
    if (ctx.usage.used >= ctx.usage.limit) {
        ctx.quotaHit = true;
        throw new QuotaExceededError(ctx.usage);
    }
}

export async function charge(ctx, tokens) {
    tokens = Math.max(0, Math.round(Number(tokens) || 0));
    if (!ctx || !tokens) return;
    const period = currentPeriod();
    const ref = Users.doc(ctx.email);
    if (!ctx.user.guest && (ctx.usage.period !== period || ctx.user.usagePeriod !== period)) {
        ctx.usage = { ...usageOf({ ...ctx.user, usagePeriod: period, tokensUsed: 0 }) };
        ctx.user.usagePeriod = period;
        ctx.user.tokensUsed = 0;
        await ref.set({ usagePeriod: period, tokensUsed: tokens }, { merge: true });
    } else {
        await ref.set({ tokensUsed: Firestore.FieldValue.increment(tokens) }, { merge: true });
    }
    ctx.user.tokensUsed = Number(ctx.user.tokensUsed || 0) + tokens;
    ctx.usage.used += tokens;
    ctx.usage.remaining = Math.max(0, ctx.usage.limit - ctx.usage.used);
}

// Check the allowance before a fixed-cost job (video, music) and charge it.
export async function chargeFlat(kind) {
    const ctx = requestContext.getStore();
    if (!ctx) return;
    assertQuota(ctx);
    await charge(ctx, FLAT_COST[kind] || 0);
}

function wrapMethod(target, name, costOf) {
    const original = target?.[name];
    if (typeof original !== 'function' || original.__metered) return;
    const wrapped = async function (...args) {
        const ctx = requestContext.getStore();
        if (ctx) assertQuota(ctx);
        const result = await original.apply(this, args);
        if (ctx) await charge(ctx, costOf(result, args));
        return result;
    };
    wrapped.__metered = true;
    target[name] = wrapped;
}

const fromUsage = (r) => r?.usageMetadata?.totalTokenCount || 0;
const embedCost = (_r, [params]) => Math.ceil(JSON.stringify(params?.contents || '').length / 4);

// Wraps one GoogleGenAI client. Chats go through client.models, so they are
// covered too. Calls made outside a signed-in request are not metered.
export function meterClient(client) {
    wrapMethod(client.models, 'generateContent', fromUsage);
    wrapMethod(client.models, 'embedContent', embedCost);
    wrapMethod(client.models, 'generateImages', () => FLAT_COST.image);
    let desc;
    for (let p = Object.getPrototypeOf(client); p && !desc; p = Object.getPrototypeOf(p)) {
        desc = Object.getOwnPropertyDescriptor(p, 'interactions');
    }
    if (desc?.get) {
        Object.defineProperty(client, 'interactions', {
            get() {
                const api = desc.get.call(client);
                wrapMethod(api, 'create', (r) => fromUsage(r) || FLAT_COST.lyria);
                return api;
            }
        });
    }
    return client;
}

// Express route registration is patched so the final handler of every route
// runs inside the signed-in user's context. Doing it per handler (instead of
// one middleware) keeps the context alive through multer's stream callbacks.
export function bindRequestContext(app) {
    for (const verb of ['get', 'post', 'put', 'patch', 'delete']) {
        const register = app[verb].bind(app);
        app[verb] = (path, ...handlers) => {
            if (typeof path !== 'string' || !handlers.length || !path.startsWith('/api/')) {
                return register(path, ...handlers);
            }
            const last = handlers.pop();
            return register(path, ...handlers, async (req, res, next) => {
                if (!req.user || !AI_ROUTES.has(path)) return last(req, res, next);
                const ctx = await loadContext(req.user.email);
                const json = res.json.bind(res);
                res.json = (body) => {
                    if (ctx.quotaHit && !res.headersSent) {
                        res.status(402);
                        return json(quotaBody(ctx.usage));
                    }
                    return json(body);
                };
                return requestContext.run(ctx, () => last(req, res, next));
            });
        };
    }
}

function quotaBody(usage) {
    return {
        success: false,
        code: 'QUOTA_EXCEEDED',
        error: 'You have used all the tokens on your plan for this month.',
        usage
    };
}

// Routes that call a model. They are refused up front once the allowance is gone.
export const AI_ROUTES = new Set([
    '/api/audit-master', '/api/continuity-audit', '/api/compare-takes', '/api/movie-memory',
    '/api/character-state', '/api/spatial-memory', '/api/camera-auditor', '/api/generate-storyboard',
    '/api/audio-continuity', '/api/production-risk', '/api/pre-shoot-risk', '/api/analyze-production',
    '/api/generate-video-previs', '/api/transcribe-video', '/api/generate-music', '/api/generate-podcast',
    '/api/visual-production-risk', '/api/sentiment-analysis', '/api/production-planning', '/api/maps-scout'
]);

// ---------- live voice (WebSocket) ----------

export async function authenticateUpgrade(req) {
    const email = readSession(req);
    if (!email) return null;
    const ctx = await loadContext(email);
    return ctx.usage.used >= ctx.usage.limit ? { ...ctx, quotaHit: true } : ctx;
}

// ---------- Creem ----------

const creditMode = () => ((process.env.CREEM_API_KEY || '').startsWith('creem_test_') ? 'test' : 'live');

function creemBase() {
    const key = process.env.CREEM_API_KEY || '';
    return key.startsWith('creem_test_') ? 'https://test-api.creem.io' : 'https://api.creem.io';
}

async function creem(path, body) {
    const r = await fetch(`${creemBase()}${path}`, {
        method: 'POST',
        headers: { 'x-api-key': process.env.CREEM_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.message || `Creem request failed (${r.status})`);
    return data;
}

function verifyCreemSignature(raw, header) {
    const secret = process.env.CREEM_WEBHOOK_SECRET;
    if (!secret || !header) return false;
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(header));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function findUserForEvent(obj) {
    const meta = obj?.metadata || obj?.subscription?.metadata || {};
    if (meta.uid) return normalEmail(meta.uid);
    const customerId = typeof obj?.customer === 'string' ? obj.customer : obj?.customer?.id;
    if (customerId) {
        const q = await Users.where('creemCustomerId', '==', customerId).limit(1).get();
        if (!q.empty) return q.docs[0].id;
    }
    const email = obj?.customer?.email;
    return email ? normalEmail(email) : null;
}

async function applyCreemEvent(evt) {
    const type = evt.eventType;
    const obj = evt.object || {};
    const email = await findUserForEvent(obj);
    if (!email) return console.warn(`Creem ${type}: no matching account`);

    const sub = type === 'checkout.completed' ? (obj.subscription || {}) : obj;
    const update = {};
    const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    if (customerId) update.creemCustomerId = customerId;
    if (sub.id) update.creemSubscriptionId = sub.id;
    if (sub.current_period_end_date) update.currentPeriodEnd = sub.current_period_end_date;

    const statusByEvent = {
        'checkout.completed': 'active',
        'subscription.active': 'active',
        'subscription.paid': 'active',
        'subscription.trialing': 'trialing',
        'subscription.canceled': 'canceled',
        'subscription.scheduled_cancel': 'scheduled_cancel',
        'subscription.past_due': 'past_due',
        'subscription.unpaid': 'unpaid',
        'subscription.paused': 'paused',
        'subscription.expired': 'expired'
    };
    if (statusByEvent[type]) update.subscriptionStatus = statusByEvent[type];
    if (type === 'subscription.update' && sub.status) update.subscriptionStatus = sub.status;
    if (!Object.keys(update).length) return;

    update.billingUpdatedAt = new Date().toISOString();
    await Users.doc(email).set(update, { merge: true });
    console.log(`Creem ${type} applied to ${email}`);
}

// ---------- routes + gate ----------

const PUBLIC_PATHS = new Set([
    '/login', '/login.html', '/signup', '/api/auth/login', '/api/auth/signup', '/api/auth/guest',
    '/api/auth/logout', '/api/billing/webhook', '/healthz', '/favicon.ico', '/favicon.svg',
    '/home', '/pricing', '/terms', '/privacy', '/refunds', '/contact', '/acceptable-use', '/api/contact', '/robots.txt'
]);
const PUBLIC_PREFIXES = ['/css/', '/fonts/', '/img/', '/js/login.js', '/js/site.js'];
const SITE_PAGES = { '/home': 'home.html', '/pricing': 'pricing.html', '/terms': 'terms.html', '/privacy': 'privacy.html', '/refunds': 'refunds.html', '/contact': 'contact.html', '/acceptable-use': 'acceptable-use.html' };

const attempts = new Map();
function throttled(req) {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const rec = attempts.get(key) || { n: 0, t: now };
    if (now - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = now; }
    rec.n += 1;
    attempts.set(key, rec);
    return rec.n > 20;
}

export function installAccounts(app) {
    // Webhook first: it needs the raw body for the signature check.
    app.post('/api/billing/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
        if (!verifyCreemSignature(raw, req.headers['creem-signature'])) {
            return res.status(401).json({ error: 'bad signature' });
        }
        let evt;
        try { evt = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'bad json' }); }
        try {
            if (evt.id) {
                try {
                    await BillingEvents.doc(String(evt.id)).create({ type: evt.eventType, at: new Date().toISOString() });
                } catch (e) {
                    if (e.code === 6) return res.json({ ok: true, duplicate: true }); // ALREADY_EXISTS
                    throw e;
                }
            }
            await applyCreemEvent(evt);
            res.json({ ok: true });
        } catch (e) {
            console.error('Creem webhook error:', e);
            if (evt.id) await BillingEvents.doc(String(evt.id)).delete().catch(() => {});
            res.status(500).json({ error: 'webhook failed' });
        }
    });

    // Session gate for pages and API.
    app.use(async (req, res, next) => {
        const p = req.path;
        if (PUBLIC_PATHS.has(p) || PUBLIC_PREFIXES.some((x) => p.startsWith(x))) return next();

        const email = readSession(req);
        if (email) {
            req.user = { email };
            // Guests may open the sign-in page to turn their visit into a real account.
            if ((p === '/login' || p === '/login.html') && !isGuestEmail(email)) return res.redirect('/');
            if (req.method === 'POST' && AI_ROUTES.has(p)) {
                const ctx = await loadContext(email).catch(() => null);
                if (ctx && ctx.usage.used >= ctx.usage.limit) return res.status(402).json(quotaBody(ctx.usage));
            }
            return next();
        }
        if (p.startsWith('/api/')) {
            return res.status(401).json({ success: false, code: 'AUTH_REQUIRED', error: 'Please sign in to continue.' });
        }
        // Signed-out visitors see the public landing page at the root.
        if (p === '/' && req.method === 'GET') return res.sendFile('home.html', { root: 'public' });
        const nextUrl = req.originalUrl && req.originalUrl !== '/' ? `?next=${encodeURIComponent(req.originalUrl)}` : '';
        return res.redirect(`/login${nextUrl}`);
    });

    app.get(['/login', '/signup'], (req, res) => res.sendFile('login.html', { root: 'public' }));
    for (const [route, file] of Object.entries(SITE_PAGES)) {
        app.get(route, (req, res) => res.sendFile(file, { root: 'public' }));
    }
    app.get('/robots.txt', (req, res) => res.type('text/plain').send(['User-agent: *', 'Allow: /', 'Disallow: /api/', ''].join('\n')));
    app.get('/healthz', (req, res) => res.send('ok'));

    const json = express.json({ limit: '100kb' });

    app.post('/api/auth/signup', json, async (req, res) => {
        if (throttled(req)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
        const email = normalEmail(req.body?.email);
        const name = String(req.body?.name || '').trim().slice(0, 80);
        const password = String(req.body?.password || '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'That email address doesn’t look right.' });
        if (password.length < 8) return res.status(400).json({ error: 'Use at least 8 characters for your password.' });
        // Placeholder identity from the pre-accounts build; old dossiers are filed under it.
        if (email === 'director@cinematch.ai' || isGuestEmail(email)) return res.status(400).json({ error: 'That email address is reserved.' });

        const ref = Users.doc(email);
        const snap = await ref.get();
        if (snap.exists && snap.data().passwordHash) {
            return res.status(409).json({ error: 'There’s already an account with this email. Try signing in.' });
        }
        const user = {
            email,
            name: name || email.split('@')[0],
            passwordHash: await bcrypt.hash(password, 11),
            createdAt: snap.exists && snap.data().createdAt ? snap.data().createdAt : new Date().toISOString(),
            usagePeriod: currentPeriod(),
            tokensUsed: 0
        };
        await ref.set(user, { merge: true });
        setSession(req, res, user);
        res.json({ user: publicUser(user), usage: usageOf(user) });
    });

    app.post('/api/auth/login', json, async (req, res) => {
        if (throttled(req)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
        const email = normalEmail(req.body?.email);
        const snap = email ? await Users.doc(email).get() : null;
        const user = snap?.exists ? snap.data() : null;
        const ok = user?.passwordHash && await bcrypt.compare(String(req.body?.password || ''), user.passwordHash);
        if (!ok) return res.status(401).json({ error: 'Email or password is incorrect.' });
        setSession(req, res, user);
        res.json({ user: publicUser(user), usage: usageOf(user) });
    });

    // Try the studio without an account: a throwaway identity with a small allowance.
    const guestStarts = new Map();
    app.post('/api/auth/guest', async (req, res) => {
        const key = req.ip || 'unknown';
        const day = new Date().toISOString().slice(0, 10);
        const rec = guestStarts.get(key);
        const n = rec && rec.day === day ? rec.n : 0;
        if (n >= GUESTS_PER_IP_PER_DAY) {
            return res.status(429).json({ error: 'Guest sessions are used up for today. Create a free account to keep going — it takes a few seconds.' });
        }
        guestStarts.set(key, { day, n: n + 1 });
        const user = {
            email: `guest-${crypto.randomBytes(12).toString('hex')}${GUEST_DOMAIN}`,
            name: 'Guest',
            guest: true,
            createdAt: new Date().toISOString(),
            usagePeriod: currentPeriod(),
            tokensUsed: 0
        };
        await Users.doc(user.email).set(user);
        setSession(req, res, user);
        res.json({ user: publicUser(user), usage: usageOf(user) });
    });

    app.post('/api/auth/logout', (req, res) => {
        clearSession(res);
        res.json({ ok: true });
    });

    app.get('/api/auth/me', async (req, res) => {
        const snap = await Users.doc(req.user.email).get();
        if (!snap.exists || !(snap.data().passwordHash || snap.data().guest)) {
            clearSession(res);
            return res.status(401).json({ code: 'AUTH_REQUIRED', error: 'Please sign in again.' });
        }
        const u = snap.data();
        res.json({ user: publicUser(u), usage: usageOf(u) });
    });

    app.get('/api/billing/plans', (req, res) => {
        res.json({
            currency: 'USD',
            free: { tokens: FREE_TOKENS, price: 0 },
            pro: { tokens: PRO_TOKENS, price: PRO_PRICE_USD, interval: 'month' },
            credits: {
                freeStart: Number(process.env.FREE_START_CREDITS || 20),
                proMonthly: Number(process.env.PRO_MONTHLY_CREDITS || 200),
                storyboard: Number(process.env.CREDITS_PER_STORYBOARD || 5),
                video: Number(process.env.CREDITS_PER_VIDEO || 80)
            },
            checkoutReady: Boolean(process.env.CREEM_API_KEY && process.env.CREEM_PRODUCT_ID)
        });
    });

    app.post('/api/billing/checkout', async (req, res) => {
        try {
            if (!process.env.CREEM_API_KEY || !process.env.CREEM_PRODUCT_ID) {
                return res.status(503).json({ error: 'Payments aren’t set up on this server yet.' });
            }
            if (isGuestEmail(req.user.email)) {
                return res.status(403).json({ code: 'GUEST', error: 'Create a free account first, then you can upgrade.' });
            }
            const origin = `${isHttps(req) ? 'https' : 'http'}://${req.get('host')}`;
            const snap = await Users.doc(req.user.email).get();
            const u = snap.data() || {};
            const session = await creem('/v1/checkouts', {
                product_id: process.env.CREEM_PRODUCT_ID,
                request_id: `${req.user.email}:${Date.now()}`,
                success_url: `${origin}/?billing=success`,
                // Same Creem customer as the user's generation wallet, so bought credits land there.
                customer: u.creemWallet?.[creditMode()]?.customerId ? { id: u.creemWallet[creditMode()].customerId } : { email: req.user.email },
                metadata: { uid: req.user.email }
            });
            res.json({ url: session.checkout_url });
        } catch (e) {
            console.error('Creem checkout error:', e.message);
            res.status(502).json({ error: 'Couldn’t open checkout. Please try again in a moment.' });
        }
    });

    app.post('/api/billing/portal', async (req, res) => {
        try {
            const snap = await Users.doc(req.user.email).get();
            const customerId = snap.data()?.creemCustomerId;
            if (!customerId) return res.status(404).json({ error: 'No billing account yet.' });
            const out = await creem('/v1/customers/billing', { customer_id: customerId });
            res.json({ url: out.customer_portal_link });
        } catch (e) {
            console.error('Creem portal error:', e.message);
            res.status(502).json({ error: 'Couldn’t open the billing portal.' });
        }
    });

    // Rough local-currency estimate for the pricing screen. Creem decides the
    // real amount at checkout.
    let rates = null;
    let ratesAt = 0;
    app.get('/api/billing/rates', async (req, res) => {
        try {
            if (!rates || Date.now() - ratesAt > 12 * 3600 * 1000) {
                const r = await fetch('https://open.er-api.com/v6/latest/USD');
                const data = await r.json();
                if (data?.rates) { rates = data.rates; ratesAt = Date.now(); }
            }
            res.json({ base: 'USD', rates: rates || {} });
        } catch {
            res.json({ base: 'USD', rates: rates || {} });
        }
    });
}
