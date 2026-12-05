// Image and video generation: content screening and Creem generation credits.
//
// Every image or video generation goes through runGeneration():
//   1. our own filter blocks clearly prohibited requests (NSFW, minors, deepfakes)
//   2. Creem's Moderation API screens the user's text (fails closed)
//   3. the user's Creem "generation" wallet is debited with that moderation id
//   4. the model runs; if it fails, the debit is reversed
// Purchases add credits to the wallet on Creem's side, so nothing here grants paid credits.

import crypto from 'crypto';
import { Users } from './models.js';
import { isGuestEmail } from './auth.js';

export const CREDIT_COST = {
    storyboard: Number(process.env.CREDITS_PER_STORYBOARD || 5),
    video: Number(process.env.CREDITS_PER_VIDEO || 80)
};
const FREE_START_CREDITS = String(Number(process.env.FREE_START_CREDITS || 20));
const WALLET = 'generation';
// Creem ids allow only letters, digits, _ - . : so users are referenced by a hash.
const userRef = (email) => 'u_' + crypto.createHash('sha256').update(String(email)).digest('hex').slice(0, 24);

export class GenerationBlocked extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

// ---------- Creem API ----------

function base() {
    const key = process.env.CREEM_API_KEY || '';
    return key.startsWith('creem_test_') ? 'https://test-api.creem.io' : 'https://api.creem.io';
}

async function api(method, path, body, timeoutMs = 8000) {
    const r = await fetch(`${base()}${path}`, {
        method,
        headers: { 'x-api-key': process.env.CREEM_API_KEY || '', 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
        const err = new Error(data?.error?.message || data?.message || `Creem ${method} ${path} failed (${r.status})`);
        err.status = r.status;
        err.code = data?.error?.code || null;
        throw err;
    }
    return data;
}

// ---------- screening ----------

// Requests we never send anywhere. Creem's moderation is the main check; this
// catches the obvious cases even if their service is slow or lenient.
const BLOCKED = [
    /\b(porn\w*|nsfw|hentai|erotic\w*|xxx|onlyfans|camgirl)\b/i,
    /\b(nude|nudes|nudity|naked|topless|bottomless|undress\w*|nudify|strip\s?tease|stripper)\b/i,
    /\b(sex|sexual\w*|sexy|intercourse|orgasm\w*|masturbat\w*|genital\w*|penis|vagina|nipples?|fetish\w*|bdsm|lingerie)\b/i,
    /\b(rape|incest|bestiality|molest\w*|grooming)\b/i,
    /\b(loli|shota|underage|paedo\w*|pedo\w*|child\s?abuse)\b/i,
    /\b(deep\s?fakes?|face\s?swap\w*|faceswap\w*)\b/i
];

export function localScreen(text) {
    const t = String(text || '');
    return BLOCKED.some((re) => re.test(t)) ? 'deny' : 'allow';
}

export async function screenPrompt(text, externalId) {
    const prompt = String(text || '').trim().slice(0, 8000);
    if (!prompt) throw new GenerationBlocked(400, 'PROMPT_REQUIRED', 'Please describe what you want to generate.');

    if (localScreen(prompt) === 'deny') {
        console.warn(`Generation blocked by local filter (${externalId})`);
        throw new GenerationBlocked(400, 'PROMPT_REJECTED',
            'This request isn’t allowed. CineMatch can’t generate sexual, explicit or abusive content, or images of real people without consent. See the Acceptable Use Policy.');
    }

    let result;
    try {
        result = await api('POST', '/v1/moderation/prompt', { prompt, external_id: externalId }, 5000);
    } catch (e) {
        // Fail closed: no screening, no generation.
        console.error('Creem moderation unavailable:', e.message);
        throw new GenerationBlocked(503, 'MODERATION_UNAVAILABLE',
            'Our content check is unavailable right now, so generation is paused. Please try again in a minute.');
    }
    if (result.decision !== 'allow') {
        console.warn(`Generation blocked by Creem moderation: ${result.decision} (${externalId})`);
        throw new GenerationBlocked(400, result.decision === 'flag' ? 'PROMPT_FLAGGED' : 'PROMPT_REJECTED',
            'This request didn’t pass our content check, so nothing was generated and no credits were used. See the Acceptable Use Policy.');
    }
    return result.id;
}

// ---------- wallet ----------

// Test and live Creem stores have separate customers and wallets, and local
// development shares the database with production, so ids are kept per mode.
export const creemMode = () => ((process.env.CREEM_API_KEY || '').startsWith('creem_test_') ? 'test' : 'live');

export async function walletCustomerId(email) {
    const u = (await Users.doc(email).get()).data() || {};
    return u.creemWallet?.[creemMode()]?.customerId || null;
}

export async function ensureWallet(email) {
    const ref = Users.doc(email);
    const u = (await ref.get()).data() || {};
    const mode = creemMode();
    const saved = u.creemWallet?.[mode];
    if (saved?.accountId) return saved.accountId;

    // Creem returns the existing customer when the email is already known.
    const customer = await api('POST', '/v1/customers', { email, name: u.name || email.split('@')[0], external_id: userRef(email) });

    const list = await api('GET', `/v1/customer-credits/accounts?customer_id=${encodeURIComponent(customer.id)}`);
    let account = (list?.data || []).find((a) => a.name === WALLET && a.status === 'active');
    if (!account) {
        account = await api('POST', '/v1/customer-credits/accounts', {
            customer_id: customer.id,
            name: WALLET,
            unit_label: 'credits',
            initial_balance: FREE_START_CREDITS
        });
    }
    await ref.set({ creemWallet: { [mode]: { customerId: customer.id, accountId: account.id } } }, { merge: true });
    return account.id;
}

export async function creditBalance(email) {
    if (isGuestEmail(email) || !process.env.CREEM_API_KEY) return null;
    const accountId = await ensureWallet(email);
    const b = await api('GET', `/v1/customer-credits/accounts/${accountId}/balance`);
    return Number(b.balance || 0);
}

// ---------- one generation ----------

export async function runGeneration({ email, kind, prompt }, generate) {
    if (isGuestEmail(email)) {
        throw new GenerationBlocked(403, 'GUEST', 'Image and video generation needs a free account. Sign up to get 20 free generation credits.');
    }
    if (!process.env.CREEM_API_KEY) {
        throw new GenerationBlocked(503, 'CREDITS_UNAVAILABLE', 'Generation credits aren’t set up on this server.');
    }
    const cost = CREDIT_COST[kind];
    const genId = `${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    const moderationId = await screenPrompt(prompt, `${userRef(email)}:${genId}`);

    let accountId;
    try {
        accountId = await ensureWallet(email);
    } catch (e) {
        console.error('Credit wallet error:', e.message);
        throw new GenerationBlocked(503, 'CREDITS_UNAVAILABLE', 'Couldn’t reach your credit balance. Please try again in a minute.');
    }

    let debit;
    try {
        debit = await api('POST', `/v1/customer-credits/accounts/${accountId}/debit`, {
            amount: String(cost),
            reference: `gen:${genId}`,
            idempotency_key: `debit_${genId}`,
            moderation_id: moderationId
        });
    } catch (e) {
        if (e.code === 'insufficient_balance') {
            const balance = await creditBalance(email).catch(() => null);
            throw new GenerationBlocked(402, 'NO_CREDITS',
                `This needs ${cost} generation credits and you have ${balance ?? 'too few'}. Upgrade to Pro for a monthly credit allowance.`,
                { cost, balance });
        }
        console.error('Credit debit error:', e.code, e.message);
        throw new GenerationBlocked(503, 'CREDITS_UNAVAILABLE', 'Couldn’t charge generation credits, so nothing was generated. Please try again.');
    }

    try {
        const out = await generate();
        return { out, cost, transactionId: debit.id };
    } catch (e) {
        try {
            await api('POST', `/v1/customer-credits/accounts/${accountId}/reverse`, { transaction_id: debit.id });
        } catch (revErr) {
            console.error(`Credit reversal FAILED for ${debit.id} (${email}); reconcile manually:`, revErr.message);
        }
        throw e;
    }
}

export function sendBlocked(res, e) {
    return res.status(e.status).json({ success: false, code: e.code, error: e.message, ...e.extra });
}
