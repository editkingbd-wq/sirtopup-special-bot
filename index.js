const { Telegraf, Markup } = require('telegraf');
const fs = require('fs');
const http = require('http');
const https = require('https');

// --- আল্ট্রা-সিকিউর গ্লোবাল এরর হ্যান্ডলার (বট ক্রাশ রোধ করতে) ---
process.on('uncaughtException', (err) => {
    console.error('CRITICAL UNCAUGHT EXCEPTION:', err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('CRITICAL UNHANDLED REJECTION:', reason);
});

// কনফিগারেশন
const BOT_TOKEN = process.env.BOT_TOKEN || '8395471740:AAF-v0dAgc36nL7sb1G5Dy6IzHmsCUlwe80';
const ADMIN_ID = process.env.ADMIN_ID || '5932254012';

// Render URL নির্ধারণ
const RENDER_URL = process.env.RENDER_EXTERNAL_URL || 'https://sirtopup-special-bot-1.onrender.com';
const PORT = process.env.PORT || 3000;
const bot = new Telegraf(BOT_TOKEN);
const DB_FILE = 'database.json';

// --- ফায়ারবেস ডেটাবেস ইউআরএল কনফিগারেশন ---
const FIREBASE_DB_URL = process.env.FIREBASE_DB_URL || 'https://sirtopupspecialbot-default-rtdb.firebaseio.com/';

let cachedDb = { users: {}, prices: { 1: {}, 2: {}, 3: {} }, numbers: {}, orders: {}, allowedUsers: [], meta: { updatedAt: 0 } };
let lastLocalWriteTime = 0;
let isFirebaseSyncInProgress = false;

// --- ফায়ারবেস সেফটি ফ্ল্যাগ (স্টার্টআপে ডিফল্ট ডেটা দিয়ে আসল ডেটা ওভাররাইট রোধ করতে) ---
let canPushToFirebase = false;      // রিমোট ডেটা নিশ্চিতভাবে লোড হওয়ার পরেই true হবে
let firstSyncDone = false;
let localLoadedFromFile = false;

// এডমিন পেন্ডিং স্টেট ট্র্যাক করার জন্য (ইন্টারেক্টিভ ফুল লিস্ট আপডেটের জন্য)
let adminPriceUpdateSessions = {};

// --- Markdown এরর হলে যাতে বট চুপ না থাকে: সেফ ফলব্যাক হেল্পার ---
function isMarkdownParseError(err) {
    const msg = (err && (err.description || err.message)) || '';
    return /can't parse entities|can't find end of|unsupported start tag/i.test(msg);
}

function stripMarkdown(text) {
    return String(text === undefined || text === null ? '' : text).replace(/[*_`]/g, '');
}

// --- টেলিগ্রাম API কলে ৬০ সেকেন্ডের টাইমআউট (কোনো কল ঝুলে গিয়ে পুরো বট আটকে যাওয়া রোধ করতে) ---
function applyApiTimeout(tg, timeoutMs = 60000) {
    if (!tg || typeof tg.callApi !== 'function' || tg.__apiTimeoutApplied) return;
    tg.__apiTimeoutApplied = true;
    const orig = tg.callApi.bind(tg);
    tg.callApi = (method, ...args) => {
        if (method === 'getUpdates') return orig(method, ...args);
        let timer;
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Telegram API timeout (${method})`)), timeoutMs);
        });
        return Promise.race([orig(method, ...args), timeoutPromise]).finally(() => clearTimeout(timer));
    };
}

// bot.telegram-এর সরাসরি কলগুলোর জন্য ফলব্যাক র‍্যাপার
(function patchTelegramFallbacks() {
    const tg = bot.telegram;

    const origSendMessage = tg.sendMessage.bind(tg);
    tg.sendMessage = async (chatId, text, extra) => {
        try {
            return await origSendMessage(chatId, text, extra);
        } catch (e) {
            if (isMarkdownParseError(e) && extra && extra.parse_mode) {
                const { parse_mode, ...rest } = extra;
                console.warn('⚠️ Markdown parse error, resending as plain text (sendMessage)');
                return await origSendMessage(chatId, stripMarkdown(text), rest);
            }
            throw e;
        }
    };

    const origSendPhoto = tg.sendPhoto.bind(tg);
    tg.sendPhoto = async (chatId, photo, extra) => {
        try {
            return await origSendPhoto(chatId, photo, extra);
        } catch (e) {
            if (isMarkdownParseError(e) && extra && extra.parse_mode) {
                const { parse_mode, caption, ...rest } = extra;
                console.warn('⚠️ Markdown parse error, resending as plain text (sendPhoto)');
                return await origSendPhoto(chatId, photo, { ...rest, caption: stripMarkdown(caption) });
            }
            throw e;
        }
    };

    const origEditMessageText = tg.editMessageText.bind(tg);
    tg.editMessageText = async (chatId, messageId, inlineMessageId, text, extra) => {
        try {
            return await origEditMessageText(chatId, messageId, inlineMessageId, text, extra);
        } catch (e) {
            if (isMarkdownParseError(e) && extra && extra.parse_mode) {
                const { parse_mode, ...rest } = extra;
                console.warn('⚠️ Markdown parse error, resending as plain text (editMessageText)');
                return await origEditMessageText(chatId, messageId, inlineMessageId, stripMarkdown(text), rest);
            }
            throw e;
        }
    };
})();

// --- ডুপ্লিকেট আপডেট প্রতিরোধের জন্য recentUpdateIds গার্ড ---
const recentUpdateIds = new Map();
const UPDATE_DEDUP_TTL_MS = 2 * 60 * 1000; // ২ মিনিট

function isDuplicateUpdate(ctx) {
    const updateId = ctx && ctx.update && ctx.update.update_id;
    if (updateId === undefined || updateId === null) return false;

    const now = Date.now();
    for (const [id, expiry] of recentUpdateIds.entries()) {
        if (expiry <= now) {
            recentUpdateIds.delete(id);
        }
    }

    if (recentUpdateIds.has(updateId)) {
        return true;
    }

    recentUpdateIds.set(updateId, now + UPDATE_DEDUP_TTL_MS);
    return false;
}

// --- ২৪/৭ পোলিং স্টেট ও Watchdog ট্র্যাকার ---
let isBotPollingRunning = false;
let isLaunchingBot = false;
let isStoppingIntentional = false;
let reconnectTimer = null;
let lastHealthCheckOk = Date.now();
let pollingGeneration = 0;

// --- শুধুমাত্র আপনার ওয়েবসাইটের এপিআই দিয়ে UID চেক ফাংশন ---
function checkFreeFireUID(uid) {
    return new Promise((resolve) => {
        const url = `https://akmtopup.com/api/checkuid?uid=${uid}`;
        const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'Accept': 'application/json' }, timeout: 8000 }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    let nickname = parsed.nickname || parsed.message || parsed.name || parsed.username || parsed.AccountName;
                    if (nickname && nickname.trim() !== '') {
                        resolve(nickname.trim());
                    } else {
                        resolve(`Player (${uid})`);
                    }
                } catch (e) {
                    resolve(`Player (${uid})`);
                }
            });
        });
        req.on('error', () => {
            resolve(`Player (${uid})`);
        });
        req.on('timeout', () => {
            req.destroy();
            resolve(`Player (${uid})`);
        });
    });
}

// --- প্যাকেজ সিরিয়াল ও সঠিক ইমোজি লিস্ট ---
const BD_PACKAGE_ORDER = [
    { name: "Weekly Membership", display: "• Wᴇᴇᴋʟʏ Mᴇᴍʙᴇʀsʜɪ𝗽 💳" },
    { name: "Monthly Membership", display: "• Mᴏɴᴛʜʟʏ Mᴇᴍʙᴇʀsʜɪ𝗽 💳" },
    { name: "Weekly Lite", display: "• Wᴇᴇᴋʟʏ Lɪᴛᴇ 💳" },
    { name: "25 Diamond", display: "• 25 💎 Diamond" },
    { name: "50 Diamond", display: "• 50 💎 Diamond" },
    { name: "100 Diamond", display: "• 100 💎 Diamond" },
    { name: "115 Diamond", display: "• 115 💎 Diamond" },
    { name: "240 Diamond", display: "• 240 💎 Diamond" },
    { name: "355 Diamond", display: "• 355 💎 Diamond" },
    { name: "610 Diamond", display: "• 610 💎 Diamond" },
    { name: "1090 Diamond", display: "• 1090 💎 Diamond" },
    { name: "1240 Diamond", display: "• 1240 💎 Diamond" },
    { name: "2530 Diamond", display: "• 2530 💎 Diamond" },
    { name: "5060 Diamond", display: "• 5060 💎 Diamond" },
    { name: "1 SQUAD 4 BOT", display: "• 1 S𝗤𝗨𝗔𝗗 4 B𝗢𝗧 🤖" },
    { name: "Level Up Package - Level 6", display: "• Lᴇᴠᴇl Uᴘ - Lᴇᴠᴇl 𝟼 💳" },
    { name: "Level Up Package - Level 10", display: "• Lᴇᴠᴇl Uᴘ - Lᴇᴠᴇl 𝟷𝟶 💳" },
    { name: "Level Up Package - Level 15", display: "• Lᴇᴠᴇl Uᴘ - Lᴇᴠᴇl 𝟷𝟻 💳" },
    { name: "Level Up Package - Level 20", display: "• Lᴇᴠᴇl Uᴘ - Lᴇᴠᴇl 𝟸𝟶 💳" },
    { name: "Level Up Package - Level 25", display: "• Lᴇᴠᴇl Uᴘ - Lᴇᴠᴇl 𝟸𝟻 💳" },
    { name: "Level Up Package - Level 30", display: "• Lᴇᴠᴇl Uᴘ - Lᴇᴠᴇl 𝟹𝟶 💳" },
    { name: "100 LIKE", display: "• 100 Lɪᴋᴇ" },
    { name: "200 LIKE", display: "• 200 Lɪᴋᴇ" }
];

const INDO_PACKAGE_ORDER = [
    { name: "Monthly Membership Indo", display: "• Mᴏɴᴛʜʟʏ 💳 Indo" },
    { name: "Weekly Membership Indo", display: "• Wᴇᴇᴋʟʏ 💳 Indo" },
    { name: "5 Diamond Indo", display: "• 5 💎 Diamond Indo" },
    { name: "50 Diamond Indo", display: "• 50 💎 Diamond Indo" },
    { name: "70 Diamond Indo", display: "• 70 💎 Diamond Indo" },
    { name: "140 Diamond Indo", display: "• 140 💎 Diamond Indo" },
    { name: "355 Diamond Indo", display: "• 355 💎 Diamond Indo" },
    { name: "720 Diamond Indo", display: "• 720 💎 Diamond Indo" },
    { name: "7290 Diamond Indo", display: "• 7290 💎 Diamond Indo" },
    { name: "Booyah Pass Indo", display: "• Bᴏᴏʏᴀʜ Pᴀss 💳 Indo" },
    { name: "Level Up Pass [Lv.6] Indo", display: "• Lᴠʟ 𝟼 💳 Indo" },
    { name: "Level Up Pass [Lv.10] Indo", display: "• Lᴠʟ 𝟷𝟶 💳 Indo" },
    { name: "Level Up Pass [Lv.15] Indo", display: "• Lᴠʟ 𝟷𝟻 💳 Indo" },
    { name: "Level Up Pass [Lv.20] Indo", display: "• Lᴠʟ 𝟸𝟶 💳 Indo" },
    { name: "Level Up Pass [Lv.25] Indo", display: "• Lᴠʟ 𝟸𝟻 💳 Indo" },
    { name: "Level Up Pass [Lv.30] Indo", display: "• Lᴠʟ 𝟹𝟶 💳 Indo" }
];

// ডিফল্ট প্রাইস লিস্ট (তিনটি লিস্টের জন্য বেস ডিফল্ট)
const DEFAULT_PRICES = {
    "Weekly Membership": "150৳", "Monthly Membership": "740৳", "Weekly Lite": "39৳",
    "25 Diamond": "20৳", "50 Diamond": "36৳", "100 Diamond": "72৳", "115 Diamond": "79৳",
    "240 Diamond": "157৳", "355 Diamond": "236৳", "610 Diamond": "403৳", "1090 Diamond": "714৳",
    "1240 Diamond": "800৳", "2530 Diamond": "1604৳", "5060 Diamond": "3210৳", "1 SQUAD 4 BOT": "190৳",
    "Level Up Package - Level 6": "39৳", "Level Up Package - Level 10": "66৳", "Level Up Package - Level 15": "66৳",
    "Level Up Package - Level 20": "66৳", "Level Up Package - Level 25": "66৳", "Level Up Package - Level 30": "95৳",
    "100 LIKE": "10৳", "200 LIKE": "19৳", "Monthly Membership Indo": "740৳", "Weekly Membership Indo": "240৳",
    "5 Diamond Indo": "10৳", "50 Diamond Indo": "63৳", "70 Diamond Indo": "82৳", "140 Diamond Indo": "164৳",
    "355 Diamond Indo": "410৳", "720 Diamond Indo": "820৳", "7290 Diamond Indo": "8000৳", "Booyah Pass Indo": "364৳",
    "Level Up Pass [Lv.6] Indo": "88৳", "Level Up Pass [Lv.10] Indo": "77৳", "Level Up Pass [Lv.15] Indo": "77৳",
    "Level Up Pass [Lv.20] Indo": "77৳", "Level Up Pass [Lv.25] Indo": "77৳", "Level Up Pass [Lv.30] Indo": "120৳"
};

// ডাটাবেজে প্রাইস স্ট্রাকচার চেক বা মাইগ্রেট করার ফাংশন
function ensurePricesStructure(pricesObj) {
    if (!pricesObj || typeof pricesObj !== 'object') {
        return { 1: { ...DEFAULT_PRICES }, 2: { ...DEFAULT_PRICES }, 3: { ...DEFAULT_PRICES } };
    }
    if (!pricesObj['1'] && !pricesObj['2'] && !pricesObj['3']) {
        const migrated = { 1: { ...DEFAULT_PRICES }, 2: { ...DEFAULT_PRICES }, 3: { ...DEFAULT_PRICES } };
        for (let k in pricesObj) {
            migrated[1][k] = pricesObj[k];
            migrated[2][k] = pricesObj[k];
            migrated[3][k] = pricesObj[k];
        }
        return migrated;
    }

    let formatted = {
        1: pricesObj['1'] ? { ...pricesObj['1'] } : { ...DEFAULT_PRICES },
        2: pricesObj['2'] ? { ...pricesObj['2'] } : { ...DEFAULT_PRICES },
        3: pricesObj['3'] ? { ...pricesObj['3'] } : { ...DEFAULT_PRICES }
    };

    for (let listNum of ['1', '2', '3']) {
        for (let key in DEFAULT_PRICES) {
            // 🛠️ পুরনো ডেটা মাইগ্রেশন: আগে Firebase-এ [ ] . চিহ্ন _ হয়ে সেভ হতো (যেমন "Level Up Pass _Lv_6_ Indo")
            const legacyKey = key.replace(/[.#$\[\]]/g, '_');
            if (legacyKey !== key && formatted[listNum][legacyKey] !== undefined) {
                formatted[listNum][key] = formatted[listNum][legacyKey];
                delete formatted[listNum][legacyKey];
            }
            if (!formatted[listNum][key]) {
                formatted[listNum][key] = DEFAULT_PRICES[key];
            }
        }
    }
    return formatted;
}

// --- ফায়ারবেসের নিষিদ্ধ ক্যারেক্টার (. # $ [ ] /) রিভার্সিবল পদ্ধতিতে এনকোড/ডিকোড ---
function encodeKey(key) {
    return String(key).replace(/[%.#$\[\]\/]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

function decodeKey(key) {
    return String(key).replace(/%(25|2E|23|24|5B|5D|2F)/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function sanitizeKeys(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) {
        return obj.map(item => sanitizeKeys(item));
    }
    const sanitized = {};
    for (let key of Object.keys(obj)) {
        sanitized[encodeKey(key)] = sanitizeKeys(obj[key]);
    }
    return sanitized;
}

function decodeKeys(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) {
        return obj.map(item => decodeKeys(item));
    }
    const decoded = {};
    for (let key of Object.keys(obj)) {
        decoded[decodeKey(key)] = decodeKeys(obj[key]);
    }
    return decoded;
}

// --- ফায়ারবেস PUT রিট্রাই হেল্পার (প্রাইস হারিয়ে যাওয়া রোধ করতে) ---
function pushDatabaseToFirebase(dataToSave, attempt = 1, maxAttempts = 4) {
    if (!FIREBASE_DB_URL) return;
    if (!canPushToFirebase) {
        console.warn('⏸️ Firebase push skipped: remote data not confirmed yet (data safety).');
        return;
    }
    try {
        const sanitizedData = sanitizeKeys(dataToSave);
        const dataString = JSON.stringify(sanitizedData);

        const cleanBase = FIREBASE_DB_URL.endsWith('/') ? FIREBASE_DB_URL.slice(0, -1) : FIREBASE_DB_URL;
        const targetUrl = `${cleanBase}/database.json`;
        const dbUrl = new URL(targetUrl);

        const reqOptions = {
            hostname: dbUrl.hostname,
            path: dbUrl.pathname + dbUrl.search,
            method: 'PUT',
            timeout: 12000,
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(dataString)
            }
        };

        const retryIfNeeded = (reason) => {
            if (attempt < maxAttempts) {
                const backoffMs = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
                console.warn(`⚠️ Firebase Save Retry (${attempt}/${maxAttempts}) after ${backoffMs}ms due to: ${reason}`);
                setTimeout(() => {
                    pushDatabaseToFirebase(cachedDb, attempt + 1, maxAttempts);
                }, backoffMs);
            } else {
                console.error(`❌ Firebase Save Failed after ${maxAttempts} attempts: ${reason}`);
            }
        };

        const req = https.request(reqOptions, (res) => {
            let responseBody = '';
            res.on('data', (chunk) => { responseBody += chunk; });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    console.log('✅ Successfully saved to Firebase!');
                } else {
                    retryIfNeeded(`HTTP ${res.statusCode}`);
                }
            });
        });

        req.on('error', (err) => {
            retryIfNeeded(err && err.message ? err.message : 'Network error');
        });

        req.on('timeout', () => {
            req.destroy();
            retryIfNeeded('Request timeout');
        });

        req.write(dataString);
        req.end();
    } catch (err) {
        console.error('Firebase Background Save Error:', err);
    }
}

function saveDatabase(data) {
    const now = Date.now();
    lastLocalWriteTime = now;
    if (!data.meta) data.meta = {};
    data.meta.updatedAt = now;

    data.prices = ensurePricesStructure(data.prices);
    cachedDb = data;

    try {
        fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
    } catch (e) {
        console.error('DB Local Save Error:', e);
    }

    if (!FIREBASE_DB_URL) return;

    setImmediate(() => {
        pushDatabaseToFirebase(cachedDb, 1, 4);
    });
}

function hasLocalData() {
    return !!(cachedDb && (Object.keys(cachedDb.users || {}).length > 0 || (cachedDb.meta && cachedDb.meta.updatedAt > 0)));
}

// --- ফায়ারবেস সিঙ্ক ফাংশন (Promise রিটার্ন করে; লোকাল লেটেস্ট প্রাইস যেন রিভার্ট না হয়) ---
function syncDataFromFirebase() {
    return new Promise((resolve) => {
        if (!FIREBASE_DB_URL) {
            canPushToFirebase = false;
            return resolve(false);
        }
        if (isFirebaseSyncInProgress) return resolve(false);
        isFirebaseSyncInProgress = true;

        let finished = false;
        const finishSync = (ok) => {
            if (finished) return;
            finished = true;
            isFirebaseSyncInProgress = false;
            resolve(!!ok);
        };

        const cleanBase = FIREBASE_DB_URL.endsWith('/') ? FIREBASE_DB_URL.slice(0, -1) : FIREBASE_DB_URL;
        const url = `${cleanBase}/database.json`;

        const req = https.get(url, { timeout: 10000 }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        console.error(`Firebase Sync HTTP ${res.statusCode}`);
                        return finishSync(false);
                    }

                    const trimmedData = (data || '').trim();

                    // রিমোট একদম খালি
                    if (trimmedData === '' || trimmedData === 'null') {
                        canPushToFirebase = true;
                        firstSyncDone = true;
                        if (hasLocalData()) {
                            pushDatabaseToFirebase(cachedDb, 1, 3);
                        }
                        return finishSync(true);
                    }

                    const parsed = decodeKeys(JSON.parse(trimmedData));
                    if (!parsed || typeof parsed !== 'object') {
                        return finishSync(false);
                    }

                    canPushToFirebase = true;

                    const remoteUpdatedAt = (parsed.meta && parsed.meta.updatedAt) ? parsed.meta.updatedAt : 0;
                    const localUpdatedAt = (cachedDb.meta && cachedDb.meta.updatedAt) ? cachedDb.meta.updatedAt : 0;

                    // বট নতুন চালু হলে (লোকাল ফাইল নেই) রিমোটের ডেটাই সবসময় আসল
                    const mustAdoptRemote = !firstSyncDone && !localLoadedFromFile;
                    const recentLocalWrite = firstSyncDone && (Date.now() - lastLocalWriteTime < 15000);
                    firstSyncDone = true;

                    if (!mustAdoptRemote) {
                        if (recentLocalWrite) {
                            pushDatabaseToFirebase(cachedDb, 1, 3);
                            return finishSync(true);
                        }
                        if (localUpdatedAt >= remoteUpdatedAt) {
                            if (localUpdatedAt > remoteUpdatedAt + 1000) {
                                pushDatabaseToFirebase(cachedDb, 1, 3);
                            }
                            return finishSync(true);
                        }
                    }

                    cachedDb.users = parsed.users || cachedDb.users || {};
                    cachedDb.prices = ensurePricesStructure(parsed.prices || cachedDb.prices);
                    cachedDb.numbers = parsed.numbers || cachedDb.numbers || {};
                    cachedDb.orders = parsed.orders || cachedDb.orders || {};
                    cachedDb.allowedUsers = parsed.allowedUsers || cachedDb.allowedUsers || [];
                    cachedDb.meta = { updatedAt: remoteUpdatedAt };

                    try {
                        fs.writeFileSync(DB_FILE, JSON.stringify(cachedDb, null, 2));
                    } catch (e) {
                        console.error('DB Local Save Error (sync):', e);
                    }
                    console.log('🔄 Data successfully synced from Firebase to Local!');
                    return finishSync(true);
                } catch (e) {
                    console.error('Firebase Sync Parse Error:', e);
                    return finishSync(false);
                }
            });
        });

        req.on('error', (err) => {
            console.error('Firebase Sync Network Error (Ignored):', err.message);
            finishSync(false);
        });

        req.on('timeout', () => {
            req.destroy();
            console.error('Firebase Sync Timeout');
            finishSync(false);
        });
    });
}

// স্টার্টআপে Firebase থেকে ডেটা লোডের জন্য কয়েকবার চেষ্টা
async function initialFirebaseLoad() {
    for (let i = 1; i <= 4; i++) {
        const ok = await syncDataFromFirebase();
        if (ok) return true;
        await new Promise((r) => setTimeout(r, 2500));
    }
    console.error('⚠️ Initial Firebase load failed. Bot will run, but Firebase saving stays paused until sync succeeds.');
    return false;
}

// লোকাল ফাইল থেকে শুধু স্টার্টআপে একবার ডেটা লোড (প্রতিবার ফাইল রিলোড করলে রেস কন্ডিশনে ডেটা হারাত)
function initLocalDatabase() {
    try {
        if (fs.existsSync(DB_FILE)) {
            const data = fs.readFileSync(DB_FILE, 'utf8');
            if (data.trim() !== '') {
                const parsed = JSON.parse(data);
                const fileUpdatedAt = (parsed.meta && parsed.meta.updatedAt) ? parsed.meta.updatedAt : 0;
                cachedDb.users = parsed.users || {};
                cachedDb.prices = ensurePricesStructure(parsed.prices);
                cachedDb.numbers = parsed.numbers || {};
                cachedDb.orders = parsed.orders || {};
                cachedDb.allowedUsers = parsed.allowedUsers || [];
                cachedDb.meta = { updatedAt: fileUpdatedAt };
                localLoadedFromFile = true;
            }
        }
    } catch (e) {
        console.error('DB Local Load Error:', e);
    }
    cachedDb.prices = ensurePricesStructure(cachedDb.prices);
}

// সবসময় মেমোরির লাইভ ডেটা রিটার্ন করে — তাই প্রাইস আপডেট করার সাথে সাথেই সব কাস্টমার নতুন দাম দেখে
function loadDatabase() {
    return cachedDb;
}

initLocalDatabase();

// রিয়েল-টাইম বাংলাদেশি ফরম্যাটেড ডেট ও টাইম জেনারেট করার হেল্পার ফাংশন
function getFormattedDateTime(timestamp = Date.now()) {
    const d = new Date(timestamp);
    return d.toLocaleString('en-GB', {
        timeZone: 'Asia/Dhaka',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    });
}

// ইউজারের জন্য নির্দিষ্ট প্রাইস লিস্ট নেওয়ার হেল্পার ফাংশন (ডিফল্ট List 3)
function getUserPriceList(userId) {
    const db = loadDatabase();
    if (db.users && db.users[userId] && db.users[userId].priceList) {
        const listNum = db.users[userId].priceList.toString();
        if (db.prices && db.prices[listNum]) {
            return db.prices[listNum];
        }
    }
    return (db.prices && db.prices['3']) ? db.prices['3'] : DEFAULT_PRICES;
}

// --- ক্যালকুলেটর হেল্পার (ইংরেজি ও বাংলা অপারেটর সমর্থনসহ) ---
function evaluateCalculatorExpression(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const trimmed = rawText.trim();

    if (trimmed.startsWith('/') || trimmed.length > 80) return null;

    const bnDigits = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };
    let normalized = trimmed.replace(/[০-৯]/g, d => bnDigits[d]);

    const hasOperator = /[\+\-\*×÷\/]|\b(যোগ|বিয়োগ|বিয়োগ|গুণ|ভাগ)\b/i.test(normalized);
    if (!hasOperator) return null;

    let displayExpr = normalized
        .replace(/\s*(?:যোগ)\s*/gi, ' + ')
        .replace(/\s*(?:বিয়োগ|বিয়োগ)\s*/gi, ' - ')
        .replace(/\s*(?:গুণ)\s*/gi, ' × ')
        .replace(/\s*(?:ভাগ)\s*/gi, ' ÷ ')
        .replace(/\s*[\*xX×]\s*/g, ' × ')
        .replace(/\s*[\/÷]\s*/g, ' ÷ ')
        .replace(/\s*\+\s*/g, ' + ')
        .replace(/\s*-\s*/g, ' - ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!/^[0-9\.\+\-\×÷\(\)\s]+$/.test(displayExpr)) return null;

    const jsExpr = displayExpr
        .replace(/×/g, '*')
        .replace(/÷/g, '/');

    if (/[\+\-\*\/]{2,}/.test(jsExpr.replace(/([\*\/])\s*-/g, '$1'))) return null;

    try {
        const result = Function(`"use strict"; return (${jsExpr});`)();
        if (typeof result !== 'number' || !Number.isFinite(result)) return null;

        const formattedResult = Number.isInteger(result)
            ? result.toString()
            : parseFloat(result.toFixed(6)).toString();

        return {
            expression: displayExpr,
            result: formattedResult
        };
    } catch (e) {
        return null;
    }
}

// --- শুধু UID চেক করার জন্য ম্যাচিং ফাংশন ---
function extractPureUID(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const bnDigits = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };
    const cleaned = rawText.trim().replace(/[০-৯]/g, d => bnDigits[d]);
    if (/^\d{5,15}$/.test(cleaned)) {
        return cleaned;
    }
    return null;
}

// --- ফ্যান্সি ইউনিকোড (Small Caps / Bold Math ইত্যাদি) সাধারণ ইংরেজি অক্ষরে রূপান্তর ---
const SMALL_CAPS_MAP = {
    'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h', 'ɪ': 'i', 'ᴊ': 'j',
    'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p', 'ǫ': 'q', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't',
    'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z'
};

function normalizeFancy(str) {
    return String(str === undefined || str === null ? '' : str)
        .normalize('NFKC')
        .replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ]/g, (ch) => SMALL_CAPS_MAP[ch] || ch);
}

// --- 🎯 BD vs INDO কঠোরভাবে আলাদা রেখে প্যাকেজ ম্যাচিং লজিক ---
function identifyPackageKey(rawName) {
    if (!rawName || typeof rawName !== 'string') return null;
    const lowerRaw = normalizeFancy(rawName).toLowerCase().trim();
    const clean = lowerRaw.replace(/[^a-z0-9]/g, '');

    const isIndo = /\bindo\b/i.test(lowerRaw) || clean.endsWith('indo') || clean.includes('indo');

    if (isIndo) {
        if (clean.includes('monthly')) return "Monthly Membership Indo";
        if (clean.includes('weekly')) return "Weekly Membership Indo";
        if (clean.includes('booyah')) return "Booyah Pass Indo";

        if (clean.includes('level') || clean.includes('lvl')) {
            if (/\b30\b|lv\.?\s*30|lvl\s*30/i.test(lowerRaw)) return "Level Up Pass [Lv.30] Indo";
            if (/\b25\b|lv\.?\s*25|lvl\s*25/i.test(lowerRaw)) return "Level Up Pass [Lv.25] Indo";
            if (/\b20\b|lv\.?\s*20|lvl\s*20/i.test(lowerRaw)) return "Level Up Pass [Lv.20] Indo";
            if (/\b15\b|lv\.?\s*15|lvl\s*15/i.test(lowerRaw)) return "Level Up Pass [Lv.15] Indo";
            if (/\b10\b|lv\.?\s*10|lvl\s*10/i.test(lowerRaw)) return "Level Up Pass [Lv.10] Indo";
            if (/\b6\b|lv\.?\s*6|lvl\s*6/i.test(lowerRaw)) return "Level Up Pass [Lv.6] Indo";
        }

        const diamondMatch = lowerRaw.match(/(\d+)\s*diamond/i);
        if (diamondMatch) {
            const targetIndoName = `${diamondMatch[1]} Diamond Indo`.toLowerCase();
            const foundIndo = INDO_PACKAGE_ORDER.find(item => item.name.toLowerCase() === targetIndoName);
            if (foundIndo) return foundIndo.name;
        }

        const nums = clean.match(/\d+/);
        if (nums) {
            const nStr = nums[0];
            for (const item of INDO_PACKAGE_ORDER) {
                if (item.name.toLowerCase().startsWith(nStr + ' diamond')) return item.name;
            }
        }

        for (const item of INDO_PACKAGE_ORDER) {
            const targetClean = item.name.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (targetClean === clean) return item.name;
        }
        return null;
    }

    if (clean.includes('weeklylite') || /\blite\b/i.test(lowerRaw)) return "Weekly Lite";
    if (clean.includes('monthly')) return "Monthly Membership";
    if (clean.includes('weekly')) return "Weekly Membership";
    if (clean.includes('squad') || /\bbot\b/i.test(lowerRaw)) return "1 SQUAD 4 BOT";

    if (clean.includes('like')) {
        if (/\b200\b/i.test(lowerRaw)) return "200 LIKE";
        if (/\b100\b/i.test(lowerRaw)) return "100 LIKE";
    }

    if (clean.includes('level') || clean.includes('lvl') || clean.includes('levelup')) {
        if (/\b30\b/i.test(lowerRaw)) return "Level Up Package - Level 30";
        if (/\b25\b/i.test(lowerRaw)) return "Level Up Package - Level 25";
        if (/\b20\b/i.test(lowerRaw)) return "Level Up Package - Level 20";
        if (/\b15\b/i.test(lowerRaw)) return "Level Up Package - Level 15";
        if (/\b10\b/i.test(lowerRaw)) return "Level Up Package - Level 10";
        if (/\b6\b/i.test(lowerRaw)) return "Level Up Package - Level 6";
    }

    const diamondMatch = lowerRaw.match(/(\d+)\s*diamond/i);
    if (diamondMatch) {
        const targetBdName = `${diamondMatch[1]} Diamond`.toLowerCase();
        const foundBd = BD_PACKAGE_ORDER.find(item => item.name.toLowerCase() === targetBdName);
        if (foundBd) return foundBd.name;
    }

    const nums = clean.match(/\d+/);
    if (nums) {
        const nStr = nums[0];
        const exactSearchStr = nStr + 'diamond';
        for (const item of BD_PACKAGE_ORDER) {
            const itemClean = item.name.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (itemClean === exactSearchStr) return item.name;
        }
    }

    for (const item of BD_PACKAGE_ORDER) {
        const targetClean = item.name.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (targetClean === clean) return item.name;
    }

    return null;
}

// প্রাইস লিস্টের প্রতিটি লাইন থেকে প্যাকেজের নাম ও দাম আলাদা করার হেল্পার
function parseSinglePriceLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return null;

    if (
        trimmed.includes('TOPUP LIST') ||
        trimmed.includes('অর্ডার করার নিয়ম') ||
        trimmed.startsWith('🛒') ||
        trimmed.startsWith('🔹') ||
        trimmed.startsWith('✨') ||
        trimmed.startsWith('🇮🇩') ||
        trimmed.startsWith('🇧🇩') ||
        trimmed.startsWith('➡️') ||
        trimmed.startsWith('✦')
    ) {
        return null;
    }

    let rawPkg = '';
    let rawPrice = '';

    if (trimmed.includes(':')) {
        const colonIdx = trimmed.lastIndexOf(':');
        rawPkg = trimmed.slice(0, colonIdx).trim();
        rawPrice = trimmed.slice(colonIdx + 1).trim();
    } else {
        const sepMatch = trimmed.match(/^(.+?)\s*(?:➪|->|=>|=|—|–|\s{2,})\s*([^\s].*)$/);
        if (sepMatch) {
            rawPkg = sepMatch[1].trim();
            rawPrice = sepMatch[2].trim();
        } else {
            const trailingPrice = trimmed.match(/^(.+?)\s+(\d+(?:\.\d+)?\s*(?:৳|tk|bdt)?)$/i);
            if (!trailingPrice) return null;
            rawPkg = trailingPrice[1].trim();
            rawPrice = trailingPrice[2].trim();
        }
    }

    rawPkg = rawPkg.replace(/^[•\-\*🔹💎💳\s]+/, '').trim();
    const priceNumMatch = rawPrice.match(/(\d+(?:\.\d+)?)/);
    if (!priceNumMatch) return null;

    const finalPrice = `${priceNumMatch[1]}৳`;
    const matchedKey = identifyPackageKey(rawPkg);
    if (!matchedKey) return null;

    return { key: matchedKey, price: finalPrice };
}

// --- হোয়াইটলিস্ট, Deduplication ও সিকিউরিটি মিডলওয়্যার ---
bot.use(async (ctx, next) => {
    try {
        if (isDuplicateUpdate(ctx)) {
            return;
        }

        // 🛡️ Markdown এরর হলে যাতে বট চুপ না থাকে — ctx.reply ও ctx.editMessageText-এ অটো ফলব্যাক
        if (ctx && typeof ctx.reply === 'function' && !ctx.__safeWrapped) {
            ctx.__safeWrapped = true;

            // টেলিগ্রামের কোনো কল ঝুলে গেলে ৬০ সেকেন্ড পর কেটে দেওয়া হবে
            applyApiTimeout(ctx.telegram);

            const origReply = ctx.reply.bind(ctx);
            ctx.reply = async (text, extra) => {
                try {
                    return await origReply(text, extra);
                } catch (e) {
                    if (isMarkdownParseError(e) && extra && extra.parse_mode) {
                        const { parse_mode, ...rest } = extra;
                        console.warn('⚠️ Markdown parse error, resending as plain text (reply)');
                        return await origReply(stripMarkdown(text), rest);
                    }
                    throw e;
                }
            };

            if (typeof ctx.editMessageText === 'function') {
                const origEdit = ctx.editMessageText.bind(ctx);
                ctx.editMessageText = async (text, extra) => {
                    try {
                        return await origEdit(text, extra);
                    } catch (e) {
                        if (isMarkdownParseError(e) && extra && extra.parse_mode) {
                            const { parse_mode, ...rest } = extra;
                            console.warn('⚠️ Markdown parse error, resending as plain text (edit)');
                            return await origEdit(stripMarkdown(text), rest);
                        }
                        throw e;
                    }
                };
            }
        }

        lastHealthCheckOk = Date.now();
        if (ctx && ctx.from) {
            const db = loadDatabase();
            const userId = ctx.from.id.toString();
            const firstName = ctx.from.first_name || 'গ্রাহক';
            const username = ctx.from.username ? `@${ctx.from.username}` : 'N/A';
            if (!db.users) db.users = {};

            let userChanged = false;
            if (userId === ADMIN_ID || (db.allowedUsers && db.allowedUsers.includes(userId))) {
                if (!db.users[userId]) {
                    db.users[userId] = {
                        balance: 0,
                        name: firstName,
                        username: username,
                        priceList: '3',
                        joinedAt: Date.now(),
                        purchases: {},
                        totalSpent: 0
                    };
                    userChanged = true;
                } else {
                    if (db.users[userId].name !== firstName) {
                        db.users[userId].name = firstName;
                        userChanged = true;
                    }
                    if (db.users[userId].username !== username) {
                        db.users[userId].username = username;
                        userChanged = true;
                    }
                    if (!db.users[userId].priceList) {
                        db.users[userId].priceList = '3';
                        userChanged = true;
                    }
                    if (!db.users[userId].joinedAt) {
                        db.users[userId].joinedAt = Date.now();
                        userChanged = true;
                    }
                    if (!db.users[userId].purchases) {
                        db.users[userId].purchases = {};
                        userChanged = true;
                    }
                    if (db.users[userId].totalSpent === undefined) {
                        db.users[userId].totalSpent = 0;
                        userChanged = true;
                    }
                }
                if (userChanged) {
                    saveDatabase(db);
                }
            }

            if (userId === ADMIN_ID && ctx.message && ctx.message.text && !ctx.message.text.startsWith('/')) {
                if (adminPriceUpdateSessions[ADMIN_ID]) {
                    const targetListNum = adminPriceUpdateSessions[ADMIN_ID];
                    delete adminPriceUpdateSessions[ADMIN_ID];

                    const fullText = ctx.message.text;
                    const lines = fullText.split('\n');
                    let updatedCount = 0;
                    const updatedKeys = new Set();
                    const newPrices = {};

                    db.prices = ensurePricesStructure(db.prices);
                    // ✅ বর্তমান দামগুলো ভিত্তি ধরা হচ্ছে (আগে DEFAULT-এ রিসেট হতো, তাই না-চেনা লাইনের দাম পুরনোতে ফিরে যেত)
                    const currentList = { ...(db.prices[targetListNum] || DEFAULT_PRICES) };

                    for (const line of lines) {
                        const parsed = parseSinglePriceLine(line);
                        if (parsed) {
                            newPrices[parsed.key] = parsed.price;
                            if (!updatedKeys.has(parsed.key)) {
                                updatedKeys.add(parsed.key);
                                updatedCount++;
                            }
                        }
                    }

                    if (updatedCount === 0) {
                        return ctx.reply(
                            `⚠️ কোনো প্যাকেজের দাম চেনা যায়নি, তাই **List ${targetListNum}** আগের মতোই আছে।\n\n` +
                            `আবার \`/setprice ${targetListNum}\` দিয়ে পুরো রেট লিস্টটি পেস্ট করে পাঠান।`,
                            { parse_mode: 'Markdown' }
                        );
                    }

                    db.prices[targetListNum] = { ...currentList, ...newPrices };
                    saveDatabase(db);

                    const missingKeys = Object.keys(DEFAULT_PRICES).filter(k => !updatedKeys.has(k));
                    let replyText =
                        `✅ **List ${targetListNum} সফলভাবে আপডেট করা হয়েছে!**\n\n` +
                        `📊 মোট \`${updatedCount}\` টি আইটেমের প্রাইস অটো-পার্স ও আপডেট করা হয়েছে।`;

                    if (missingKeys.length > 0) {
                        const shown = missingKeys.slice(0, 15).map(k => `• \`${k}\``).join('\n');
                        const more = missingKeys.length > 15 ? `\n… আরও ${missingKeys.length - 15} টি` : '';
                        replyText += `\n\n⚠️ নিচের ${missingKeys.length} টি প্যাকেজের দাম টেক্সটে পাওয়া যায়নি, তাই আগের দামই আছে:\n${shown}${more}`;
                    }

                    return ctx.reply(replyText, { parse_mode: 'Markdown' });
                }
            }

            if (userId === ADMIN_ID && ctx.message && ctx.message.reply_to_message) {
                const replyMsg = ctx.message.reply_to_message;
                let targetUserId = null;
                const textToSearch = replyMsg.text || replyMsg.caption || '';
                const match = textToSearch.match(/🆔 (?:ইউজার আইডি|User ID):\s*`?(\d+)`?/i);
                if (match && match[1]) {
                    targetUserId = match[1];
                }
                if (targetUserId) {
                    if (ctx.message.text && !ctx.message.text.startsWith('/')) {
                        await bot.telegram.sendMessage(targetUserId, `💬 **অ্যাডমিন রিপ্লাই:**\n\n${ctx.message.text}`, { parse_mode: 'Markdown' });
                        return ctx.reply(`✅ মেসেজটি সফলভাবে কাস্টমারের কাছে পাঠানো হয়েছে! (\`${targetUserId}\`)`, { parse_mode: 'Markdown' });
                    } else if (ctx.message.photo) {
                        const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
                        const caption = ctx.message.caption ? `💬 **অ্যাডমিন রিপ্লাই:**\n\n${ctx.message.caption}` : '💬 **অ্যাডমিন একটি ছবি পাঠিয়েছেন।**';
                        await bot.telegram.sendPhoto(targetUserId, photoId, { caption: caption, parse_mode: 'Markdown' });
                        return ctx.reply(`✅ ছবিটি সফলভাবে কাস্টমারের কাছে পাঠানো হয়েছে! (\`${targetUserId}\`)`, { parse_mode: 'Markdown' });
                    }
                }
            }
            if (userId !== ADMIN_ID) {
                if (!db.allowedUsers || !db.allowedUsers.includes(userId)) {
                    return ctx.reply('⛔ দুঃখিত! আপনার টেলিগ্রাম আইডিটি এই বট ব্যবহারের জন্য অনুমোদিত নয়। অনুগ্রহ করে অ্যাডমিনের কাছ থেকে এক্সেস নিয়ে নিন।');
                }
            }
            if (userId !== ADMIN_ID && ctx.message && !ctx.message.text?.match(/^sverify/i)) {
                const hasPhoto = ctx.message.photo && ctx.message.photo.length > 0;
                const captionText = ctx.message.caption ? `\n📝 ক্যাপশন: "${ctx.message.caption}"` : '';
                if (hasPhoto) {
                    const photoFileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
                    const captionMsg = `📷 **কাস্টমার ছবি পাঠিয়েছে!**\n\n👤 নাম: ${firstName}\n🔹 ইউজারনেম: ${username}\n🆔 ইউজার আইডি: \`${userId}\`${captionText}`;
                    await bot.telegram.sendPhoto(ADMIN_ID, photoFileId, { caption: captionMsg, parse_mode: 'Markdown' }).catch(err => console.error('Failed to forward photo:', err));
                } else if (ctx.message.text) {
                    const forwardText = `💬 **কাস্টমারের মেসেজ এসেছে!**\n\n👤 নাম: ${firstName}\n🔹 ইউজারনেম: ${username}\n🆔 ইউজার আইডি: \`${userId}\`\n\n✉️ মেসেজ: "${ctx.message.text}"`;
                    await bot.telegram.sendMessage(ADMIN_ID, forwardText, { parse_mode: 'Markdown' })
                        .catch(err => console.error('Failed to forward message:', err));
                }
            }
        }
        await next();
    } catch (err) {
        console.error('Middleware Error:', err);
    }
});

// বট স্টার্ট
bot.start((ctx) => {
    return ctx.reply('✨ **SIRTOPUP Special Customer Bot**-এ আপনাকে স্বাগতম!\n\nসব কমান্ড দেখতে `stp` লিখুন।', { parse_mode: 'Markdown' }).catch(()=>{});
});

// --- SPAID হিস্ট্রি জেনারেটর ফাংশন ---
function generatePurchaseHistoryText(targetUserObj) {
    const name = targetUserObj.name || 'গ্রাহক';
    const username = targetUserObj.username || 'N/A';
    const userId = targetUserObj.userId || 'N/A';
    const joinedDateStr = targetUserObj.joinedAt ? getFormattedDateTime(targetUserObj.joinedAt) : 'N/A';
    const purchases = targetUserObj.purchases || {};
    const totalSpent = targetUserObj.totalSpent || 0;

    let bdMainText = "";
    for(let i = 0; i < 14; i++) {
        let item = BD_PACKAGE_ORDER[i];
        let count = purchases[item.name] || 0;
        bdMainText += `${item.display.padEnd(28, ' ')} ➪ × ${count}\n`;
    }

    let lvlUpText = "";
    for(let i = 15; i <= 20; i++) {
        let item = BD_PACKAGE_ORDER[i];
        let count = purchases[item.name] || 0;
        lvlUpText += `${item.display.padEnd(28, ' ')} ➪ × ${count}\n`;
    }

    let likeText = "";
    for(let i = 21; i < BD_PACKAGE_ORDER.length; i++) {
        let item = BD_PACKAGE_ORDER[i];
        let count = purchases[item.name] || 0;
        likeText += `${item.display.padEnd(28, ' ')} ➪ × ${count}\n`;
    }

    let message = "```💳 ✨ 𝑷𝑼𝑹𝑪𝑯𝑨𝑺𝑬 𝑯𝑰𝑺𝑻𝑶𝑹𝒀 ✨ 💳\n";
    message += "✨─────────────────────────────────────✨\n\n";
    message += `👤 Name       : ${name}\n`;
    message += `🔹 Username   : ${username}\n`;
    message += `🆔 User ID    : \`${userId}\`\n`;
    message += `📅 Joined Date: ${joinedDateStr}\n\n`;
    message += "🇧🇩 B𝗔𝗡𝗚𝗟𝗔𝗗𝗘𝗦𝗛 P𝗨𝗥𝗖𝗛𝗔𝗦𝗘𝗦:\n";
    message += "✨─────────────────────────────────────✨\n";
    message += bdMainText;
    message += "\n✦ ──────────────────────✦\n";
    message += "⚡ Lᴇᴠᴇl Uᴘ Pᴀss\n";
    message += "✦ ──────────────────────✦\n";
    message += lvlUpText;
    message += "\n✦ ──────────────────────✦\n";
    message += "(👍ᵔᴥᵔ)👍 FF Lɪᴋᴇ\n";
    message += "✦ ──────────────────────✦\n";
    message += likeText;
    message += "\n───────────────୨ৎ─────────\n";
    message += `💸 TOTAL BDT SPENT : ${totalSpent.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} BDT\n`;
    message += "───────────────୨ৎ─────────\n";
    message += "M𝗮𝗻𝗮𝗴𝗲𝗱 𝗯𝘆 : S𝗜𝗥 T𝗼𝗽𝘂𝗽™```";

    return message;
}

// --- spaid কমান্ড ---
async function handleSpaidCommand(ctx, argUserId) {
    try {
        const senderId = ctx.from.id.toString();
        const db = loadDatabase();

        let targetId = senderId;
        if (argUserId) {
            if (senderId !== ADMIN_ID) {
                return ctx.reply('⚠️ শুধুমাত্র অ্যাডমিন অন্য ইউজারের হিস্ট্রি দেখতে পারবেন!');
            }
            targetId = argUserId.trim();
        }

        if (!db.users || !db.users[targetId]) {
            return ctx.reply('❌ এই ইউজারের কোনো পারচেস হিস্ট্রি ডেটাবেজে পাওয়া যায়নি।', { parse_mode: 'Markdown' });
        }

        const userData = db.users[targetId];
        userData.userId = targetId;

        const historyMessage = generatePurchaseHistoryText(userData);
        return ctx.reply(historyMessage, { parse_mode: 'Markdown' }).catch(() => {});
    } catch (e) {
        console.error('Spaid Command Error:', e);
        return ctx.reply('❌ হিস্ট্রি লোড করতে সমস্যা হয়েছে।');
    }
}

// --- প্রাইস লিস্ট মেসেজ জেনারেটর (srate ও অ্যাডমিনের getlist একই কোড ব্যবহার করে) ---
function buildPriceListMessage(prices, listNum, footerBlock) {
    const priceOf = (item) => prices[item.name] || DEFAULT_PRICES[item.name] || 'নিয়মিত আপডেট';
    const row = (item) => `${item.display.padEnd(28, ' ')} ➪ ${priceOf(item)}\n`;

    let message = "```💳 S𝗜𝗥 T𝗼𝗽𝘂𝗽 L𝗶𝘀𝘁 " + listNum + " P𝗿𝗶𝗰𝗲 L𝗶𝘀𝘁..♡\n";
    message += "✨─────────────────────────────────────✨\n\n";
    message += "🇧🇩 B𝗔𝗡𝗚𝗟𝗔𝗗𝗘𝗦𝗛 U𝗜𝗗 T𝗢𝗣𝗨𝗣 L𝗜𝗦𝗧 💎\n";
    message += "✨─────────────────────────────────────✨\n\n";

    for (let i = 0; i < 3; i++) message += row(BD_PACKAGE_ORDER[i]);

    message += "\n";

    for (let i = 3; i < 14; i++) message += row(BD_PACKAGE_ORDER[i]);

    message += "\n✦ ──────────────────────✦\n";
    message += "⚡ Lᴇᴠᴇl Uᴘ Pᴀss\n";
    message += "✦ ──────────────────────✦\n";

    for (let i = 15; i <= 20; i++) message += row(BD_PACKAGE_ORDER[i]);

    message += "\n✦ ──────────────✦\n";
    message += "(👍ᵔᴥᵔ)👍 FF Lɪᴋᴇ\n";
    message += "✦ ──────────────✦\n";

    for (let i = 21; i < BD_PACKAGE_ORDER.length; i++) message += row(BD_PACKAGE_ORDER[i]);

    message += "\n✦ ──────────────────────✦\n";
    message += "🤖 Gᴜɪʟᴅ Gʟᴏʀʏ Bᴏ𝘁\n";
    message += "✦ ──────────────────────✦\n";
    message += row(BD_PACKAGE_ORDER[14]) + "\n";

    message += "✨─────────────────────────────────────✨\n";
    message += "🇮🇩 I𝗡𝗗𝗢𝗡𝗘𝗦𝗜𝗔 T𝗢𝗣𝗨𝗣 L𝗜𝗦𝗧 💎\n";
    message += "✨─────────────────────────────────────✨\n\n";

    for (let i = 0; i < 2; i++) message += row(INDO_PACKAGE_ORDER[i]);

    message += "\n";

    for (let i = 2; i < 9; i++) message += row(INDO_PACKAGE_ORDER[i]);

    message += "\n✦ ──────────────────────✦\n";
    message += "⚡ Iɴᴅᴏ Lᴇᴠᴇl Uᴘ Pᴀss\n";
    message += "✦ ──────────────────────✦\n";

    for (let i = 10; i < INDO_PACKAGE_ORDER.length; i++) message += row(INDO_PACKAGE_ORDER[i]);

    message += "\n✦ ──────────────✦\n";
    message += "🎟️ Bᴏᴏʏᴀʜ Pᴀss\n";
    message += "✦ ──────────────✦\n";
    message += row(INDO_PACKAGE_ORDER[9]) + "\n";

    message += footerBlock;
    message += "M𝗮𝗻𝗮𝗴𝗲𝗱 𝗯𝘆 : S𝗜𝗥 T𝗼𝗽𝘂𝗽™```";

    return message;
}

// srate কমান্ড হেল্পার — সবসময় লাইভ ডেটাবেজ থেকে ইউজারের নিজের লিস্টের লেটেস্ট দাম দেখায় (/start লাগে না)
function handleSrateCommand(ctx) {
    try {
        const userId = ctx.from.id.toString();
        const db = loadDatabase();
        const userObj = db.users && db.users[userId] ? db.users[userId] : {};
        const assignedListNum = (userObj.priceList || '3').toString();
        const prices = (db.prices && db.prices[assignedListNum]) ? db.prices[assignedListNum] : getUserPriceList(userId);

        const footer =
            "───────────────୨ৎ─────────\n" +
            "🛒 অর্ডার করার নিয়ম:\n" +
            "🔹 BD Order: stp [Player_ID] [Package]\n" +
            "🔹 Indo Order: indostp [Player_ID] [Package]\n" +
            "───────────────୨ৎ─────────\n";

        const message = buildPriceListMessage(prices, assignedListNum, footer);
        return ctx.reply(message, { parse_mode: 'Markdown' }).catch(() => {});
    } catch (e) {
        console.error('Srate Error:', e);
    }
}

// snumber হেল্পার
function handleSnumberCommand(ctx) {
    try {
        const db = loadDatabase();
        const num = db.numbers || {};
        const bkashNum = num.bkash || '01XXXXXXXXX';
        const nagadNum = num.nagad || '01XXXXXXXXX';
        const rocketNum = num.rocket || '01XXXXXXXXX';

        let message = `✨ **FLEX** ✨\n`;
        message += `➯ **PAYMENT NUMBERS ✔️**\n`;
        message += `━━━━━━━━━━━━━━━━━━━\n\n`;
        message += `➯ **bKash (Personal):** \`${bkashNum}\`\n\n`;
        message += `➯ **NAGAD (Personal):** \`${nagadNum}\`\n\n`;
        message += `➯ **ROCKET (Personal):** \`${rocketNum}\`\n\n`;
        message += `━━━━━━━━━━━━━━━━━━━\n`;
        message += `➥ টাকা পাঠানোর পর \`sverify transactionid\` পাঠাবেন। (^~^)\n\n`;
        message += `📢 **গুরুত্বপূর্ণ নোটিশ** 📢\n`;
        message += `⚠️ সর্বনিম্ন পেমেন্ট নির্দেশিকা:\n`;
        message += `আপনি বিকাশ, নগদ কিংবা রকেট—যেকোনো মাধ্যমেই পেমেন্ট করুন না কেন, সর্বনিম্ন ৬,০০০ টাকার নিচে অ্যাড মানি করলে আপনার অ্যাকাউন্টে ব্যালেন্স যোগ করা হবে না।\n\n`;
        message += `⚠️ বিশেষ দ্রষ্টব্য: অ্যাডমিনের সাথে সরাসরি কথা বলে ব্যালেন্স অ্যাড করাতে চাইলে অবশ্যই চার্জ বাবদ ৫০ টাকা কেটে নেওয়া হবে।\n\n`;
        message += `Powered by : SIR TOPUP™`;

        return ctx.reply(message, { parse_mode: 'Markdown' }).catch(()=>{});
    } catch(e) {
        console.error('Snumber Error:', e);
    }
}

// sbalance হেল্পার
function handleSbalanceCommand(ctx) {
    try {
        const db = loadDatabase();
        const userId = ctx.from.id.toString();
        const user = db.users[userId] || { balance: 0, name: ctx.from.first_name || 'গ্রাহক', username: ctx.from.username ? `@${ctx.from.username}` : 'N/A', priceList: '3' };

        const balanceText = `♡ Nᴀᴍᴇ          : ${user.name}\n\n` +
                            `✦ Usᴇʀɴᴀᴍᴇ   : ${user.username}\n` +
                            `✦ Uꜱᴇʀ ID  		 : \`${userId}\`\n` +
                            `✦ Pʀɪᴄᴇ Lɪsᴛ : List ${user.priceList || '3'}\n` +
                            `✦ BᴀʟᴀɴᴄE  	 : ${user.balance} BDT`;

        return ctx.reply(balanceText, { parse_mode: 'Markdown' }).catch(()=>{});
    } catch(e) {
        console.error('Sbalance Error:', e);
    }
}

// sverify হেল্পার
async function handleSverifyCommand(ctx, rawTrx) {
    try {
        const trxId = (rawTrx || '').trim();
        const userId = ctx.from.id.toString();
        const username = ctx.from.username ? `@${ctx.from.username}` : 'N/A';
        const name = ctx.from.first_name || 'গ্রাহক';
        if (!trxId) {
            return ctx.reply('❌ সঠিক নিয়মে TrxID সহ লিখুন।\nউদাহরণ: `sverify 8XJ92KLM`', { parse_mode: 'Markdown' });
        }
        await ctx.reply(`🔍 **পেমেন্ট ভেরিফিকেশন ম্যানুয়ালি সাবমিট হয়েছে!**\n\n🆔 TrxID: \`${trxId}\`\n⏳ অ্যাডমিন খুব শীঘ্রই পেমেন্ট চেক করে আপনার ব্যালেন্স আপডেট করে দেবেন।`, { parse_mode: 'Markdown' });
        const adminMsg = `🔍 **নতুন পেমেন্ট ভেরিফাই রিকোয়েস্ট (ম্যানুয়াল)!** 🔍\n\n` +
                         `👤 নাম: ${name}\n` +
                         `🔹 ইউজারনেম: ${username}\n` +
                         `🆔 ইউজার আইডি: \`${userId}\`\n` +
                         `🧾 TrxID: \`${trxId}\``;
        await bot.telegram.sendMessage(ADMIN_ID, adminMsg, { parse_mode: 'Markdown' });
    } catch (e) {
        console.error('Sverify Error:', e);
    }
}

// --- প্যাকেজ ম্যাচিং (BD) ---
function matchBDPackage(input) {
    const cleanInput = normalizeFancy(input).toLowerCase().replace(/[^a-z0-9]/g, '');

    for (const item of BD_PACKAGE_ORDER) {
        const dbNameClean = item.name.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (dbNameClean === cleanInput) return item.name;
    }
    for (const item of BD_PACKAGE_ORDER) {
        const dbNameClean = item.name.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (cleanInput.includes(dbNameClean)) return item.name;
    }

    if (cleanInput.includes('weeklylite') || cleanInput.includes('lite')) return "Weekly Lite";
    if (cleanInput.includes('weekly')) return "Weekly Membership";
    if (cleanInput.includes('monthly')) return "Monthly Membership";
    if (cleanInput.includes('squad') || cleanInput.includes('bot')) return "1 SQUAD 4 BOT";
    if (cleanInput.includes('like')) {
        if (cleanInput.includes('200')) return "200 LIKE";
        return "100 LIKE";
    }
    if (cleanInput.includes('levelup') || cleanInput.includes('level') || cleanInput.includes('lvl')) {
        if (cleanInput.includes('30')) return "Level Up Package - Level 30";
        if (cleanInput.includes('25')) return "Level Up Package - Level 25";
        if (cleanInput.includes('20')) return "Level Up Package - Level 20";
        if (cleanInput.includes('15')) return "Level Up Package - Level 15";
        if (cleanInput.includes('10')) return "Level Up Package - Level 10";
        if (cleanInput.includes('6')) return "Level Up Package - Level 6";
    }

    const numbers = input.match(/\d+/);
    if (numbers) {
        const numStr = numbers[0];
        for (const item of BD_PACKAGE_ORDER) {
            if (item.name.toLowerCase().startsWith(numStr + ' diamond') || item.name.toLowerCase() === numStr + ' diamond') {
                return item.name;
            }
        }
    }
    return null;
}

// --- প্যাকেজ ম্যাচিং (Indo) ---
function matchIndoPackage(input) {
    const cleanInput = normalizeFancy(input).toLowerCase().replace(/[^a-z0-9]/g, '');

    for (const item of INDO_PACKAGE_ORDER) {
        const dbNameClean = item.name.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (dbNameClean === cleanInput) return item.name;
    }
    for (const item of INDO_PACKAGE_ORDER) {
        const dbNameClean = item.name.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (cleanInput.includes(dbNameClean)) return item.name;
    }

    if (cleanInput.includes('weekly')) return "Weekly Membership Indo";
    if (cleanInput.includes('monthly')) return "Monthly Membership Indo";
    if (cleanInput.includes('booyah')) return "Booyah Pass Indo";
    if (cleanInput.includes('levelup') || cleanInput.includes('lvl')) {
        if (cleanInput.includes('30')) return "Level Up Pass [Lv.30] Indo";
        if (cleanInput.includes('25')) return "Level Up Pass [Lv.25] Indo";
        if (cleanInput.includes('20')) return "Level Up Pass [Lv.20] Indo";
        if (cleanInput.includes('15')) return "Level Up Pass [Lv.15] Indo";
        if (cleanInput.includes('10')) return "Level Up Pass [Lv.10] Indo";
        if (cleanInput.includes('6')) return "Level Up Pass [Lv.6] Indo";
    }

    const numbers = input.match(/\d+/);
    if (numbers) {
        const numStr = numbers[0];
        for (const item of INDO_PACKAGE_ORDER) {
            if (item.name.toLowerCase().includes(numStr)) {
                return item.name;
            }
        }
    }
    return null;
}

// --- বাংলাদেশ অর্ডার হেল্পার ---
async function handleBdOrderCommand(ctx, rawArgs) {
    try {
        const fullText = (rawArgs || '').trim();
        const parts = fullText.split(/\s+/);
        if (parts.length < 2) {
            return ctx.reply('❌ অর্ডার করার সঠিক নিয়ম: `stp [Player_ID] [Package]`\nএকাধিক অর্ডারের নিয়ম: `stp [Player_ID] [Package] [Quantity]` বা `stp [Player_ID] [Package] * [Quantity]`', { parse_mode: 'Markdown' });
        }
        const playerId = parts[0];
        let rawPackageName = '';
        let quantity = 1;

        const lastPart = parts[parts.length - 1];
        if (!isNaN(lastPart) && parts.length >= 3) {
            quantity = parseInt(lastPart, 10);
            if (quantity < 1) quantity = 1;
            rawPackageName = parts.slice(1, parts.length - 1).join(' ');
        } else {
            const joinedRest = parts.slice(1).join(' ');
            const multiMatch = joinedRest.match(/(.+?)\s*(?:[\*xX])\s*(\d+)$/);
            if (multiMatch) {
                rawPackageName = multiMatch[1].trim();
                quantity = parseInt(multiMatch[2], 10);
                if (quantity < 1) quantity = 1;
            } else {
                rawPackageName = joinedRest;
            }
        }

        const userId = ctx.from.id.toString();

        const checkingMsg = await ctx.reply(`🔍 প্লেয়ার আইডি (\`${playerId}\`) চেক করা হচ্ছে...`, { parse_mode: 'Markdown' });
        const gameNickname = await checkFreeFireUID(playerId);
        try { await ctx.telegram.deleteMessage(ctx.chat.id, checkingMsg.message_id); } catch(err) {}

        const db = loadDatabase();
        if(!db.users[userId]) {
            db.users[userId] = { balance: 0, name: ctx.from.first_name || 'গ্রাহক', username: ctx.from.username ? `@${ctx.from.username}` : 'N/A', priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
        }
        const user = db.users[userId];
        const prices = getUserPriceList(userId);

        const exactPackageName = matchBDPackage(rawPackageName);
        if (!exactPackageName) {
            return ctx.reply(`❌ **'${rawPackageName}'** নামের কোনো প্যাকেজ খুঁজে পাওয়া যায়নি। \`srate\` চেক করুন।`, { parse_mode: 'Markdown' });
        }

        const priceStr = prices[exactPackageName] || DEFAULT_PRICES[exactPackageName];
        let unitPrice = 0;
        if (priceStr) {
            const numericPrice = parseFloat(priceStr.replace(/[^0-9.]/g, ''));
            if (!isNaN(numericPrice)) unitPrice = numericPrice;
        }

        const totalPrice = unitPrice * quantity;

        if (user.balance < totalPrice) {
            return ctx.reply(`❌ আপনার অ্যাকাউন্টে পর্যাপ্ত ব্যালেন্স নেই।\n\n💰 প্রয়োজনীয় ব্যালেন্স: **${totalPrice} BDT**\n💳 আপনার বর্তমান ব্যালেন্স: **${user.balance} BDT**`, { parse_mode: 'Markdown' });
        }

        const tempOrderId = 'ORD-' + Math.floor(100000 + Math.random() * 900000);
        const displayPackageText = quantity > 1 ? `${exactPackageName} x ${quantity}` : exactPackageName;

        const confirmMsg = `🛒 𝑶𝒓𝒅𝒆𝒓 𝑪𝒐𝒏𝒇𝒊𝒓𝒎𝒂𝒕𝒊𝒐𝒏 (𝑷𝒓𝒆𝒗𝒊𝒆𝒘)\n\n` +
                           `👤 Player Name : **${gameNickname}**\n` +
                           `🆔 Player ID : \`${playerId}\`\n` +
                           `💎 Package : **${displayPackageText}**\n` +
                           `💵 Order Price : **${totalPrice} BDT**\n` +
                           `💳 Your Balance: **${user.balance} BDT**\n\n` +
                           `⚠️ প্লেয়ার নাম ও আইডি ঠিক থাকলে **"Confirm Order"** বাটনে ক্লিক করুন।`;

        // অর্ডার আগে সেভ করা হচ্ছে, যাতে বাটন ক্লিকের আগেই ডেটা তৈরি থাকে
        db.orders[tempOrderId] = {
            userId: userId,
            username: ctx.from.username ? `@${ctx.from.username}` : 'N/A',
            name: ctx.from.first_name || 'গ্রাহক',
            playerId: playerId,
            gameNickname: gameNickname,
            packageName: exactPackageName,
            quantity: quantity,
            price: totalPrice,
            orderType: 'BD',
            status: 'Preview'
        };
        saveDatabase(db);

        await ctx.reply(confirmMsg, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [
                    Markup.button.callback('✅ Confirm Order', `userconfirm_${tempOrderId}_BD`),
                    Markup.button.callback('❌ Cancel Order', `usercancel_${tempOrderId}`)
                ]
            ])
        });
    } catch (e) {
        console.error('Order Error:', e);
        return ctx.reply('❌ অর্ডার করতে সমস্যা হয়েছে। আবার চেষ্টা করুন।');
    }
}

// --- ইন্দোনেশিয়া অর্ডার হেল্পার ---
async function handleIndoOrderCommand(ctx, rawArgs) {
    try {
        const text = (rawArgs || '').trim();
        const parts = text.split(/\s+/);
        if (parts.length < 2) {
            return ctx.reply('❌ অর্ডার করার সঠিক নিয়ম: `indostp [Player_ID] [Package]`', { parse_mode: 'Markdown' });
        }
        const playerId = parts[0];
        const rawPackageName = parts.slice(1).join(' ');
        const userId = ctx.from.id.toString();

        const checkingMsg = await ctx.reply(`🔍 ইন্দোনেশিয়া প্লেয়ার আইডি (\`${playerId}\`) চেক করা হচ্ছে...`, { parse_mode: 'Markdown' });
        const gameNickname = await checkFreeFireUID(playerId);
        try { await ctx.telegram.deleteMessage(ctx.chat.id, checkingMsg.message_id); } catch(err) {}

        const db = loadDatabase();
        if(!db.users[userId]) {
            db.users[userId] = { balance: 0, name: ctx.from.first_name || 'গ্রাহক', username: ctx.from.username ? `@${ctx.from.username}` : 'N/A', priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
        }
        const user = db.users[userId];
        const prices = getUserPriceList(userId);

        const exactPackageName = matchIndoPackage(rawPackageName);
        if (!exactPackageName) {
            return ctx.reply(`❌ ইন্দোনেশিয়া লিস্টে **'${rawPackageName}'** প্যাকেজটি পাওয়া যায়নি।`, { parse_mode: 'Markdown' });
        }

        const priceStr = prices[exactPackageName] || DEFAULT_PRICES[exactPackageName];
        let productPrice = 0;
        if (priceStr) {
            const numericPrice = parseFloat(priceStr.replace(/[^0-9.]/g, ''));
            if (!isNaN(numericPrice)) productPrice = numericPrice;
        }

        if (user.balance < productPrice) {
            return ctx.reply(`❌ পর্যাপ্ত ব্যালেন্স নেই। প্রয়োজনীয়: **${productPrice} BDT**`, { parse_mode: 'Markdown' });
        }

        const tempOrderId = 'INDO-' + Math.floor(100000 + Math.random() * 900000);
        const confirmMsg = `🛒 𝑰𝑵𝑫𝑶 𝑶𝒓𝒅𝒆𝒓 𝑪𝒐𝒏𝒇𝒊𝒓𝒎𝒂𝒕𝒊𝒐𝒏 (𝑷𝒓𝒆𝒗𝒊𝒆𝒘)\n\n` +
                           `👤 Player Name : **${gameNickname}**\n` +
                           `🆔 Player ID : \`${playerId}\`\n` +
                           `💎 Package : **${exactPackageName}**\n` +
                           `💵 Order Price : **${productPrice} BDT**\n` +
                           `💳 Your Balance: **${user.balance} BDT**\n\n` +
                           `⚠️ নাম ও আইডি ঠিক থাকলে **"Confirm Order"** বাটনে ক্লিক করুন।`;

        db.orders[tempOrderId] = {
            userId: userId,
            username: ctx.from.username ? `@${ctx.from.username}` : 'N/A',
            name: ctx.from.first_name || 'গ্রাহক',
            playerId: playerId,
            gameNickname: gameNickname,
            packageName: exactPackageName,
            quantity: 1,
            price: productPrice,
            orderType: 'INDO',
            status: 'Preview'
        };
        saveDatabase(db);

        await ctx.reply(confirmMsg, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [
                    Markup.button.callback('✅ Confirm Order', `userconfirm_${tempOrderId}_INDO`),
                    Markup.button.callback('❌ Cancel Order', `usercancel_${tempOrderId}`)
                ]
            ])
        });
    } catch (e) {
        console.error('Indo Order Error:', e);
        return ctx.reply('❌ অর্ডার করতে সমস্যা হয়েছে। আবার চেষ্টা করুন।');
    }
}

// --- কাস্টমার বাটন ক্লিক হ্যান্ডলার ---
bot.action(/^userconfirm_(.+)_(.+)$/, async (ctx) => {
    try {
        const orderId = ctx.match[1];
        const orderType = ctx.match[2];
        const db = loadDatabase();
        if (!db.orders || !db.orders[orderId]) {
            await ctx.answerCbQuery('❌ এই অর্ডারের তথ্য পাওয়া যায়নি। আবার চেষ্টা করুন।');
            return ctx.editMessageText('❌ **অর্ডার মেয়াদোত্তীর্ণ বা বাতিল হয়ে গেছে।**');
        }
        const tempOrder = db.orders[orderId];
        if (tempOrder.status !== 'Preview') {
            return ctx.answerCbQuery(`⚠️ এই অর্ডারটি ইতিমধ্যে ${tempOrder.status} করা হয়েছে!`);
        }
        const userId = ctx.from.id.toString();
        if (tempOrder.userId !== userId) {
            return ctx.answerCbQuery('⚠️ এটি আপনার অর্ডার নয়!');
        }
        if (!db.users[userId]) {
            db.users[userId] = { balance: 0, name: ctx.from.first_name || 'গ্রাহক', username: ctx.from.username ? `@${ctx.from.username}` : 'N/A', priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
        }
        const user = db.users[userId];
        if (user.balance < tempOrder.price) {
            await ctx.answerCbQuery('❌ আপনার অ্যাকাউন্টে পর্যাপ্ত ব্যালেন্স নেই!');
            return ctx.editMessageText('❌ **অর্ডার ব্যর্থ হয়েছে!** পর্যাপ্ত ব্যালেন্স নেই।');
        }

        const oldBalance = user.balance;
        user.balance -= tempOrder.price;
        const newBalance = user.balance;
        tempOrder.oldBalance = oldBalance;
        tempOrder.newBalance = newBalance;
        tempOrder.status = 'Pending';

        // ব্যালেন্স কাটার সাথে সাথেই সেভ (নেটওয়ার্ক কলের আগে), যাতে কোনো অবস্থাতেই ডেটা হারিয়ে না যায়
        saveDatabase(db);

        const displayPackageName = (tempOrder.quantity && tempOrder.quantity > 1) ? `${tempOrder.packageName} x ${tempOrder.quantity}` : tempOrder.packageName;

        await ctx.editMessageText(
            `✅ 𝒀𝒐𝒖𝒓 𝑶𝒓𝒅𝒆𝒓 𝑯𝒂𝒔 𝑩𝒆𝒆𝒏 𝑺𝒖𝒃𝒎𝒊𝒕𝒕𝒆𝒅!\n\n` +
            `📋 Order ID : \`${orderId}\`\n` +
            `👤 Player : **${tempOrder.gameNickname}**\n` +
            `🆔 Player ID : \`${tempOrder.playerId}\`\n` +
            `💎 Package : **${displayPackageName}**\n` +
            `💵 Cost : **${tempOrder.price} BDT**\n` +
            `💳 Balance : **${newBalance} BDT**\n\n` +
            `⏳ অ্যাডমিন খুব শীঘ্রই আপনার অর্ডারটি সম্পন্ন করবেন।`,
            { parse_mode: 'Markdown' }
        );
        tempOrder.customerMessageId = ctx.callbackQuery.message.message_id;
        saveDatabase(db);

        const adminMsg = `🚨 𝑵𝒆𝒘 ${orderType} 𝑶𝒓𝒅𝒆𝒓 𝑹𝒆𝒄𝒆𝒊𝒗𝒆𝒅! 🚨\n\n` +
                         `📋 Order ID : \`${orderId}\`\n` +
                         `👤 Customer : ${tempOrder.name}\n` +
                         `🔹 Username : ${tempOrder.username}\n` +
                         `🆔 User ID : \`${userId}\`\n\n` +
                         `➖➖➖➖➖➖➖➖➖➖➖➖\n` +
                         `🎮 𝑷𝑳𝑨𝒀𝑬𝑹 𝑰𝑵𝑭𝑶𝑹𝑴𝑨𝑻𝑰𝑶𝑵 🎮\n` +
                         `👤 Player : **${tempOrder.gameNickname}**\n` +
                         `🆔 Player ID : \`${tempOrder.playerId}\`\n` +
                         `➖➖➖➖➖➖➖➖➖➖➖➖\n\n` +
                         `💎 Package : **${displayPackageName}**\n` +
                         `💵 Price : **${tempOrder.price} BDT**`;
        await bot.telegram.sendMessage(ADMIN_ID, adminMsg, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [
                    Markup.button.callback('✅ Complete', `complete_${orderId}`),
                    Markup.button.callback('❌ Cancel', `cancel_${orderId}`)
                ]
            ])
        });
        await ctx.answerCbQuery('অর্ডার সাবমিট হয়েছে!');
    } catch (e) {
        console.error('User Confirm Error:', e);
    }
});

bot.action(/^usercancel_(.+)$/, async (ctx) => {
    try {
        const orderId = ctx.match[1];
        const db = loadDatabase();
        if (db.orders && db.orders[orderId]) {
            delete db.orders[orderId];
            saveDatabase(db);
        }
        await ctx.editMessageText('❌ **অর্ডারটি ক্যানসেল করা হয়েছে।** কোনো টাকা কাটা হয়নি।');
        await ctx.answerCbQuery('অর্ডার ক্যানসেল করা হয়েছে!');
    } catch (e) {
        console.error('User Cancel Error:', e);
    }
});

// --- অ্যাডমিন বাটন ক্লিক হ্যান্ডলার ---
bot.action(/^(complete|cancel)_(.+)$/, async (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) {
        return ctx.answerCbQuery('⚠️ অনুমোদিত নন!');
    }
    const action = ctx.match[1];
    const orderId = ctx.match[2];
    const db = loadDatabase();

    if (!db.orders || !db.orders[orderId]) {
        await ctx.answerCbQuery('❌ এই অর্ডারটি ডেটাবেজে পাওয়া যায়নি বা এটি অনেক পুরোনো।');
        return ctx.editMessageText('❌ **অর্ডারটি ডেটাবেজে খুঁজে পাওয়া যায়নি।**').catch(()=>{});
    }

    const order = db.orders[orderId];

    if (order.status === 'Completed' || order.status === 'Cancelled') {
        await ctx.answerCbQuery(`⚠️ এই অর্ডারটি ইতিমধ্যে ${order.status} করা হয়েছে!`);
        return;
    }

    const displayPackageName = (order.quantity && order.quantity > 1) ? `${order.packageName} x ${order.quantity}` : order.packageName;

    if (action === 'complete') {
        order.status = 'Completed';

        if (order.orderType === 'BD') {
            if (!db.users[order.userId]) {
                db.users[order.userId] = { balance: 0, name: order.name, username: order.username, priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
            }
            const uData = db.users[order.userId];
            if (!uData.purchases) uData.purchases = {};
            if (uData.totalSpent === undefined) uData.totalSpent = 0;

            const qty = order.quantity || 1;
            const pkgName = order.packageName;

            if (pkgName) {
                uData.purchases[pkgName] = (uData.purchases[pkgName] || 0) + qty;
            }

            uData.totalSpent += order.price;
        }

        saveDatabase(db);

        const adminCompleteMsg = `✅ 𝑶𝒓𝒅𝒆𝒓 𝑪𝒐𝒎𝒑𝒍𝒆𝒕𝒆𝒅!\n\n` +
                                 `📋 Order ID : \`${orderId}\`\n` +
                                 `👤 Customer : ${order.name}\n` +
                                 `🆔 User ID : \`${order.userId}\`\n\n` +
                                 `🎮 Player : **${order.gameNickname || 'N/A'}**\n` +
                                 `🆔 Player ID : \`${order.playerId}\`\n\n` +
                                 `💎 Package : **${displayPackageName}**\n` +
                                 `💵 Price : **${order.price} BDT**`;

        try {
            await ctx.editMessageText(adminCompleteMsg, { parse_mode: 'Markdown' });
        } catch (err) {
            await ctx.reply(adminCompleteMsg, { parse_mode: 'Markdown' }).catch(()=>{});
        }

        const customerMsg = `🟢 𝑶𝒓𝒅𝒆𝒓 𝑪𝒐𝒎𝒑𝒍𝒆𝒕𝒆𝒅 𝑺𝒖𝒄𝒄𝒆𝒔𝒔𝒇𝒖𝒍𝒍𝒚!\n\n` +
                            `📋 Order ID : \`${orderId}\`\n` +
                            `👤 Player : **${order.gameNickname || 'N/A'}**\n` +
                            `🆔 Player ID : \`${order.playerId}\`\n` +
                            `💎 Package : **${displayPackageName}**\n\n` +
                            `💰 𝑩𝒂𝒍𝒂𝒏𝒄𝒆 𝑺𝒖𝒎𝒎𝒂𝒓𝒚:\n` +
                            `💳 Previous Balance : **${order.oldBalance} BDT**\n` +
                            `🔻 Order Cost : **-${order.price} BDT**\n` +
                            `✨ Current Balance : **${order.newBalance} BDT**\n\n` +
                            `❤️ SIRTOPUP-এর সাথে থাকার জন্য ধন্যবাদ!`;

        try {
            if (order.customerMessageId) {
                await bot.telegram.editMessageText(order.userId, order.customerMessageId, null, customerMsg, { parse_mode: 'Markdown' });
            } else {
                await bot.telegram.sendMessage(order.userId, customerMsg, { parse_mode: 'Markdown' });
            }
        } catch (err) {
            await bot.telegram.sendMessage(order.userId, customerMsg, { parse_mode: 'Markdown' }).catch(()=>{});
        }
        await ctx.answerCbQuery('অর্ডার সফলভাবে কমপ্লিট করা হয়েছে!');
    }
    else if (action === 'cancel') {
        order.status = 'Cancelled';
        if (!db.users[order.userId]) db.users[order.userId] = { balance: 0, priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
        db.users[order.userId].balance += order.price;
        const currentRefundedBalance = db.users[order.userId].balance;
        saveDatabase(db);

        const adminCancelMsg = `❌ 𝑶𝒓𝒅𝒆𝒓 𝑪𝒂𝒏𝒄𝒆𝒍𝒍𝒆𝒅 & 𝑹𝒆𝒇𝒖𝒏𝒅𝒆𝒅!\n\n` +
                               `📋 Order ID : \`${orderId}\`\n` +
                               `👤 Customer : ${order.name}\n` +
                               `🆔 User ID : \`${order.userId}\`\n\n` +
                               `🎮 Player : **${order.gameNickname || 'N/A'}**\n` +
                               `🆔 Player ID : \`${order.playerId}\`\n\n` +
                               `💎 Package : **${displayPackageName}**\n` +
                               `💵 Refunded : **${order.price} BDT**`;

        try {
            await ctx.editMessageText(adminCancelMsg, { parse_mode: 'Markdown' });
        } catch (err) {
            await ctx.reply(adminCancelMsg, { parse_mode: 'Markdown' }).catch(()=>{});
        }

        const customerCancelMsg = `🔴 𝑶𝒓𝒅𝒆𝒓 𝑪𝒂𝒏𝒄𝒆𝒍𝒍𝒆𝒅!\n\n` +
                                  `📋 Order ID : \`${orderId}\`\n` +
                                  `👤 Player : **${order.gameNickname || 'N/A'}**\n` +
                                  `🆔 Player ID : \`${order.playerId}\`\n` +
                                  `💎 Package : **${displayPackageName}**\n\n` +
                                  `💵 Refund Amount : **+${order.price} BDT**\n` +
                                  `💰 Current Balance: ${currentRefundedBalance} BDT`;

        try {
            if (order.customerMessageId) {
                await bot.telegram.editMessageText(order.userId, order.customerMessageId, null, customerCancelMsg, { parse_mode: 'Markdown' });
            } else {
                await bot.telegram.sendMessage(order.userId, customerCancelMsg, { parse_mode: 'Markdown' });
            }
        } catch (err) {
            await bot.telegram.sendMessage(order.userId, customerCancelMsg, { parse_mode: 'Markdown' }).catch(()=>{});
        }
        await ctx.answerCbQuery('অর্ডার বাতিল ও টাকা রিফান্ড করা হয়েছে!');
    }
});

// --- ব্রডকাস্ট কমান্ড ---
bot.command('allusersmsg', async (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const customBroadcastText = ctx.message.text.replace(/^\/allusersmsg\s*/i, '').trim();
        if (!customBroadcastText) {
            return ctx.reply('❌ ব্রডকাস্ট করার জন্য মেসেজ দিন।\n\nউদাহরণ: `/allusersmsg পেমেন্ট নম্বর আপডেট করা হয়েছে! snumber চেক করুন।`', { parse_mode: 'Markdown' });
        }
        const db = loadDatabase();
        const users = db.users || {};
        const userKeys = Object.keys(users);
        if (userKeys.length === 0) {
            return ctx.reply('⚠️ ব্রডকাস্ট পাঠাতে কোনো কাস্টমার পাওয়া যায়নি।');
        }

        const formattedBroadcastMsg = `┌────────────────────────────────────────┐\n` +
                                      `│ 📢 ✨ 𝑺𝑰𝑹𝑻𝑶𝑷𝑼𝑷 𝑨𝑵𝑵𝑶𝑼𝑵𝑪𝑬𝑴𝑬𝑵𝑻 ✨ 📢 │\n` +
                                      `├────────────────────────────────────────┤\n` +
                                      `│\n` +
                                      `│ ${customBroadcastText}\n` +
                                      `│\n` +
                                      `└────────────────────────────────────────┘`;
        let successCount = 0;
        let failCount = 0;
        await ctx.reply(`⏳ সকল কাস্টমারের কাছে মেসেজ ব্রডকাস্ট করা হচ্ছে... (মোট: ${userKeys.length} জন)`);
        for (const targetId of userKeys) {
            try {
                await bot.telegram.sendMessage(targetId, formattedBroadcastMsg);
                successCount++;
            } catch (err) {
                failCount++;
            }
        }
        return ctx.reply(
            `📢 **ব্রডকাস্ট সম্পন্ন হয়েছে!**\n\n` +
            `✅ সফলভাবে পাঠানো হয়েছে: \`${successCount}\` জন\n` +
            `❌ ব্যর্থ (বট ব্লক করা): \`${failCount}\` জন`,
            { parse_mode: 'Markdown' }
        );
    } catch (e) {
        console.error('Broadcast Error:', e);
        return ctx.reply('❌ ব্রডকাস্ট পাঠাতে সমস্যা হয়েছে।');
    }
});

// --- /mybotuser ---
bot.command('mybotuser', async (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const db = loadDatabase();
        const users = db.users || {};
        const userKeys = Object.keys(users);
        const totalUsers = userKeys.length;
        if (totalUsers === 0) {
            return ctx.reply('🤖 **বর্তমানে আপনার বটে কোনো কাস্টমার যুক্ত নেই।**', { parse_mode: 'Markdown' });
        }
        let headerMsg = `👥 **বটের মোট কাস্টমার সংখ্যা:** \`${totalUsers}\` জন\n\n📋 **কাস্টমারদের তালিকা:**\n\n`;
        let userListText = '';
        let count = 1;
        for (const uId of userKeys) {
            const uData = users[uId];
            const name = uData.name || 'N/A';
            const username = uData.username || 'N/A';
            const balance = uData.balance !== undefined ? uData.balance : 0;
            const priceList = uData.priceList || '3';
            const entry = `*${count}.* 👤 **নাম:** ${name}\n` +
                          ` 🔹 **ইউজারনেম:** ${username}\n` +
                          ` 🆔 **ইউজার আইডি:** \`${uId}\`\n` +
                          ` 📋 **প্রাইস লিস্ট:** List ${priceList}\n` +
                          ` 💰 **ব্যালেন্স:** ${balance} BDT\n\n`;
            if ((headerMsg + userListText + entry).length > 3800) {
                await ctx.reply(headerMsg + userListText, { parse_mode: 'Markdown' });
                headerMsg = '';
                userListText = entry;
            } else {
                userListText += entry;
            }
            count++;
        }
        if (userListText.length > 0) {
            await ctx.reply(headerMsg + userListText, { parse_mode: 'Markdown' });
        }
    } catch (e) {
        console.error('Mybotuser Error:', e);
        return ctx.reply('❌ কাস্টমার লিস্ট লোড করতে সমস্যা হয়েছে।');
    }
});

// --- /smsg ---
bot.command('smsg', async (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const text = ctx.message.text.replace(/^\/smsg\s*/i, '').trim();
        const parts = text.split(' ');
        if (parts.length < 2) {
            return ctx.reply('❌ সঠিক নিয়মে লিখুন।\nব্যবহার: `/smsg [User_ID] [আপনার মেসেজ]`', { parse_mode: 'Markdown' });
        }
        const targetUserId = parts[0].trim();
        const customMessage = parts.slice(1).join(' ');
        await bot.telegram.sendMessage(targetUserId, `💬 **অ্যাডমিন মেসেজ:**\n\n${customMessage}`, { parse_mode: 'Markdown' });
        return ctx.reply(`✅ সফলভাবে ইউজার আইডি \`${targetUserId}\`-এর কাছে মেসেজ পাঠানো হয়েছে!`, { parse_mode: 'Markdown' });
    } catch (e) {
        console.error('Smsg Error:', e);
        return ctx.reply('❌ মেসেজ পাঠাতে সমস্যা হয়েছে। সঠিক User ID দিন।');
    }
});

// --- /spaid [User_ID] (অ্যাডমিন মেনুতে আছে, তাই স্ল্যাশ কমান্ড হিসেবেও কাজ করবে) ---
bot.command('spaid', async (ctx) => {
    if (!ctx.from) return;
    const arg = ctx.message.text.split(/\s+/)[1];
    return handleSpaidCommand(ctx, arg && /^\d+$/.test(arg) ? arg : undefined);
});

// --- পেমেন্ট নম্বর সেটআপ ---
bot.command('setbkash', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const num = ctx.message.text.split(' ')[1];
        if (!num) return ctx.reply('❌ বিকাশ নম্বর দিন।\nব্যবহার: `/setbkash 01XXXXXXXXX`', { parse_mode: 'Markdown' });
        const db = loadDatabase();
        if (!db.numbers) db.numbers = {};
        db.numbers.bkash = num;
        saveDatabase(db);
        return ctx.reply(`✅ বিকাশ নম্বর আপডেট হয়েছে: **${num}**`, { parse_mode: 'Markdown' });
    } catch(e) {}
});

bot.command('setnagad', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const num = ctx.message.text.split(' ')[1];
        if (!num) return ctx.reply('❌ নগদ নম্বর দিন।\nব্যবহার: `/setnagad 01XXXXXXXXX`', { parse_mode: 'Markdown' });
        const db = loadDatabase();
        if (!db.numbers) db.numbers = {};
        db.numbers.nagad = num;
        saveDatabase(db);
        return ctx.reply(`✅ নগদ নম্বর আপডেট হয়েছে: **${num}**`, { parse_mode: 'Markdown' });
    } catch(e) {}
});

bot.command('setrocket', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const num = ctx.message.text.split(' ')[1];
        if (!num) return ctx.reply('❌ রকেট নম্বর দিন।\nব্যবহার: `/setrocket 01XXXXXXXXX`', { parse_mode: 'Markdown' });
        const db = loadDatabase();
        if (!db.numbers) db.numbers = {};
        db.numbers.rocket = num;
        saveDatabase(db);
        return ctx.reply(`✅ রকেট নম্বর আপডেট হয়েছে: **${num}**`, { parse_mode: 'Markdown' });
    } catch(e) {}
});

// --- ইউজার ম্যানেজমেন্ট ও লিস্ট অ্যাসাইন ---
bot.command('slist1', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const args = ctx.message.text.split(' ');
        if (args.length < 2) return ctx.reply('ব্যবহার: `/slist1 [User_ID]`', { parse_mode: 'Markdown' });
        const targetId = args[1].trim();
        const db = loadDatabase();
        if (!db.users) db.users = {};
        if (!db.users[targetId]) {
            db.users[targetId] = { balance: 0, name: 'User', username: 'N/A', priceList: '1', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
        } else {
            db.users[targetId].priceList = '1';
        }
        saveDatabase(db);
        return ctx.reply(`✅ ইউজার আইডি \`${targetId}\`-কে সফলভাবে **List 1** (Special)-এ যুক্ত করা হয়েছে!`, { parse_mode: 'Markdown' });
    } catch(e) { console.error('Slist1 Error:', e); }
});

bot.command('slist2', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const args = ctx.message.text.split(' ');
        if (args.length < 2) return ctx.reply('ব্যবহার: `/slist2 [User_ID]`', { parse_mode: 'Markdown' });
        const targetId = args[1].trim();
        const db = loadDatabase();
        if (!db.users) db.users = {};
        if (!db.users[targetId]) {
            db.users[targetId] = { balance: 0, name: 'User', username: 'N/A', priceList: '2', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
        } else {
            db.users[targetId].priceList = '2';
        }
        saveDatabase(db);
        return ctx.reply(`✅ ইউজার আইডি \`${targetId}\`-কে সফলভাবে **List 2** (Wholesaler)-এ যুক্ত করা হয়েছে!`, { parse_mode: 'Markdown' });
    } catch(e) { console.error('Slist2 Error:', e); }
});

bot.command('slist3', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const args = ctx.message.text.split(' ');
        if (args.length < 2) return ctx.reply('ব্যবহার: `/slist3 [User_ID]`', { parse_mode: 'Markdown' });
        const targetId = args[1].trim();
        const db = loadDatabase();
        if (!db.users) db.users = {};
        if (!db.users[targetId]) {
            db.users[targetId] = { balance: 0, name: 'User', username: 'N/A', priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
        } else {
            db.users[targetId].priceList = '3';
        }
        saveDatabase(db);
        return ctx.reply(`✅ ইউজার আইডি \`${targetId}\`-কে সফলভাবে **List 3** (Reseller)-এ যুক্ত করা হয়েছে!`, { parse_mode: 'Markdown' });
    } catch(e) { console.error('Slist3 Error:', e); }
});

bot.command('addbot', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const args = ctx.message.text.split(' ');
        if (args.length < 2) return ctx.reply('ব্যবহার: `/addbot [User_ID]`', { parse_mode: 'Markdown' });
        const targetId = args[1].trim();
        const db = loadDatabase();
        if (!db.allowedUsers) db.allowedUsers = [];
        if (!db.allowedUsers.includes(targetId)) {
            db.allowedUsers.push(targetId);
            if (!db.users[targetId]) {
                db.users[targetId] = { balance: 0, name: 'User', username: 'N/A', priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };
            }
            saveDatabase(db);
            return ctx.reply(`✅ সফলভাবে ইউজার আইডি \`${targetId}\`-কে বটের এক্সেস দেওয়া হয়েছে!`, { parse_mode: 'Markdown' });
        } else {
            return ctx.reply('⚠️ এই ইউজার আইডিটি ইতিমধ্যে অনুমোদিত তালিকায় রয়েছে।');
        }
    } catch (e) {}
});

bot.command('removebot', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const args = ctx.message.text.split(' ');
        if (args.length < 2) return ctx.reply('ব্যবহার: `/removebot [User_ID]`', { parse_mode: 'Markdown' });
        const targetId = args[1].trim();
        const db = loadDatabase();
        let removed = false;
        if (db.allowedUsers) {
            const index = db.allowedUsers.indexOf(targetId);
            if (index !== -1) {
                db.allowedUsers.splice(index, 1);
                removed = true;
            }
        }
        if (db.users && db.users[targetId]) {
            delete db.users[targetId];
            removed = true;
        }
        if (removed) {
            saveDatabase(db);
            return ctx.reply(`🚪 ইউজার আইডি \`${targetId}\`-কে সফলভাবে রিমুভ ও কাস্টমার তালিকা থেকে মুছে ফেলা হয়েছে!`, { parse_mode: 'Markdown' });
        } else {
            return ctx.reply('⚠️ এই ইউজার আইডিটি অনুমোদিত বা কাস্টমার তালিকায় পাওয়া যায়নি।');
        }
    } catch (e) {}
});

// --- ফুল রেট লিস্ট আপডেট: /setprice [1/2/3] ---
bot.command('setprice', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const text = ctx.message.text.replace(/^\/setprice\s*/, '').trim();
        if (!text) {
            return ctx.reply('❌ সঠিক নিয়মে লিখুন।\nব্যবহার: `/setprice [1/2/3]`\nউদাহরণ: `/setprice 1`', { parse_mode: 'Markdown' });
        }
        const listNum = text.trim();
        if (listNum !== '1' && listNum !== '2' && listNum !== '3') {
            return ctx.reply('❌ সঠিক লিস্ট নম্বর দিন: `1`, `2` অথবা `3`।\nউদাহরণ: `/setprice 1`', { parse_mode: 'Markdown' });
        }

        adminPriceUpdateSessions[ADMIN_ID] = listNum;

        return ctx.reply(
            `📋 **List ${listNum} সিলেক্ট করা হয়েছে।**\n\n` +
            `এখন আপনার পুরো রেট লিস্টের টেক্সট এখানে কপি করে পেস্ট করে সেন্ড করুন। বট একদম নিখুঁতভাবে প্যাকেজ চিনিয়ে আপডেট করে নেবে!`,
            { parse_mode: 'Markdown' }
        );
    } catch (e) {
        console.error('Setprice Session Error:', e);
        return ctx.reply('❌ সমস্যা হয়েছে। আবার চেষ্টা করুন।');
    }
});

// --- একক আইটেম আপডেট: /setitem ---
bot.command('setitem', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const text = ctx.message.text.replace(/^\/setitem\s*/, '').trim();
        const parts = text.split(' ');
        if (parts.length < 3) {
            return ctx.reply('❌ সঠিক নিয়মে লিখুন।\nব্যবহার: `/setitem [লিস্ট নম্বর] [প্যাকেজের নাম] [দাম]`\nউদাহরণ: `/setitem 2 Weekly Membership 145৳`', { parse_mode: 'Markdown' });
        }
        const listNum = parts[0].trim();
        if (listNum !== '1' && listNum !== '2' && listNum !== '3') {
            return ctx.reply('❌ সঠিক লিস্ট নম্বর দিন: `1`, `2` অথবা `3`।', { parse_mode: 'Markdown' });
        }
        const restText = parts.slice(1).join(' ').trim();
        const lastSpaceIdx = restText.lastIndexOf(' ');
        if (lastSpaceIdx === -1) return ctx.reply('❌ সঠিক ফরম্যাটে লিখুন।');

        const rawPkgName = restText.substring(0, lastSpaceIdx).trim();
        const price = restText.substring(lastSpaceIdx + 1).trim();

        const matchedKey = identifyPackageKey(rawPkgName);
        if (!matchedKey) {
            return ctx.reply(`❌ **'${rawPkgName}'** নামের প্যাকেজটি চিনতে পারিনি। সঠিক প্যাকেজ নাম দিন।`);
        }

        const db = loadDatabase();
        db.prices = ensurePricesStructure(db.prices);
        db.prices[listNum][matchedKey] = price;
        saveDatabase(db);

        return ctx.reply(`✅ **List ${listNum}** সফলভাবে আপডেট হয়েছে:\n\n🔹 **${matchedKey}** ➡️ ${price}`, { parse_mode: 'Markdown' });
    } catch (e) {
        console.error('Setitem Error:', e);
        return ctx.reply('❌ আইটেম আপডেট করতে সমস্যা হয়েছে।');
    }
});

// --- প্রাইস লিস্ট দেখার ফাংশন (অ্যাডমিন) ---
function sendPriceListToAdmin(ctx, listNum) {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const db = loadDatabase();
        db.prices = ensurePricesStructure(db.prices);
        const prices = db.prices[listNum] || DEFAULT_PRICES;

        const footer =
            "───────────────୨ৎ─────────\n" +
            `📋 Current View: List ${listNum}\n` +
            "───────────────୨ৎ─────────\n";

        const message = buildPriceListMessage(prices, listNum, footer);
        return ctx.reply(message, { parse_mode: 'Markdown' }).catch(() => {});
    } catch (e) {
        console.error('Getlist Error:', e);
        return ctx.reply('❌ লিস্ট দেখতে সমস্যা হয়েছে।');
    }
}

bot.command('getlist1', (ctx) => sendPriceListToAdmin(ctx, '1'));
bot.command('getlist2', (ctx) => sendPriceListToAdmin(ctx, '2'));
bot.command('getlist3', (ctx) => sendPriceListToAdmin(ctx, '3'));

bot.command('checkbalance', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const args = ctx.message.text.split(' ');
        if (args.length < 2) return ctx.reply('ব্যবহার: `/checkbalance [User_ID]`', { parse_mode: 'Markdown' });
        const targetId = args[1];
        const db = loadDatabase();
        const user = db.users[targetId] || { balance: 0, name: 'Unknown', username: 'N/A', priceList: '3' };

        const checkText = `♡ Nᴀᴍᴇ          : ${user.name}\n\n` +
                          `✦ Usᴇʀɴᴀᴍᴇ   : ${user.username}\n` +
                          `✦ Uꜱᴇʀ ID  		 : \`${targetId}\`\n` +
                          `✦ Pʀɪᴄᴇ Lɪsᴛ : List ${user.priceList || '3'}\n` +
                          `✦ BᴀʟᴀɴᴄE  	 : ${user.balance} BDT`;

        return ctx.reply(checkText, { parse_mode: 'Markdown' });
    } catch(e) {}
});

// --- অ্যাডমিন ব্যালেন্স অ্যাড ---
bot.command('addbalance', (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const args = ctx.message.text.split(' ');
        if (args.length < 3) return ctx.reply('ব্যবহার: `/addbalance [User_ID] [টাকা]`', { parse_mode: 'Markdown' });
        const targetId = args[1];
        const amount = parseFloat(args[2]);
        if (isNaN(amount)) return ctx.reply('❌ সঠিক টাকার পরিমাণ লিখুন।');

        const db = loadDatabase();
        if (!db.users) db.users = {};
        if (!db.users[targetId]) db.users[targetId] = { balance: 0, name: 'Unknown', username: 'N/A', priceList: '3', joinedAt: Date.now(), purchases: {}, totalSpent: 0 };

        const oldBalance = db.users[targetId].balance;
        db.users[targetId].balance += amount;
        const newBalance = db.users[targetId].balance;
        saveDatabase(db);

        if (amount >= 0) {
            const customerMsg = `🎉 𝐁𝐀𝐋𝐀𝐍𝐂𝐄 𝐀𝐃𝐃𝐄𝐃 𝐒𝐔𝐂𝐂𝐄𝐒𝐒𝐅𝐔𝐋𝐋𝐘!\n` +
                                `✨────────────────────────✨\n\n` +
                                `💳 Previous Balance : ${oldBalance} BDT\n` +
                                `➕ Added Amount   : ${amount} BDT\n` +
                                `💰 Current Balance  : ${newBalance} BDT\n\n` +
                                `✨────────────────────────✨\n` +
                                `❤️ Thank you for using SIR TOPUP™!`;

            bot.telegram.sendMessage(targetId, customerMsg).catch(()=>{});
            return ctx.reply(`✅ সফলভাবে ইউজার **${targetId}**-এর অ্যাকাউন্টে **${amount} BDT** যোগ করা হয়েছে।`, { parse_mode: 'Markdown' });
        } else {
            const positiveAmount = Math.abs(amount);
            bot.telegram.sendMessage(targetId, `⚠️ **Balance Deducted!**\nAmount: -${positiveAmount} BDT\nCurrent Balance: ${newBalance} BDT`).catch(()=>{});
            return ctx.reply(`🔻 ইউজার **${targetId}**-এর অ্যাকাউন্ট থেকে **${positiveAmount} BDT** বিয়োগ করা হয়েছে।`, { parse_mode: 'Markdown' });
        }
    } catch(e) {}
});

// --- পিন মেনু ---
bot.command('pinmenu', async (ctx) => {
    if (!ctx.from || ctx.from.id.toString() !== ADMIN_ID) return;
    try {
        const menuText = `⚙️ 𝐒𝐈𝐑𝐓𝐎𝐏𝐔𝐏 𝐀𝐃𝐌𝐈𝐍 𝐂𝐎𝐍𝐓𝐑𝐎𝐋 𝐃𝐀𝐒𝐇𝐁𝐎𝐀𝐑𝐃 ⚙️\n` +
                         `✨────────────────────────────────────────✨\n\n` +
                         `📢 **1. BROADCAST & MESSAGING**\n` +
                         `----------------------------------------\n` +
                         `• \`/allusersmsg [মেসেজ]\`\n` +
                         `  (সকল কাস্টমারদের ইনবক্সে ব্রডকাস্ট পাঠাতে)\n\n` +
                         `• \`/smsg [User_ID] [মেসেজ]\`\n` +
                         `  (নির্দিষ্ট ইউজারের কাছে ডিরেক্ট মেসেজ পাঠাতে)\n\n\n` +
                         `💰 **2. BALANCE & HISTORY**\n` +
                         `----------------------------------------\n` +
                         `• \`/addbalance [User_ID] [টাকা]\`\n` +
                         `  (ইউজারের ব্যালেন্স যোগ বা বিয়োগ করতে)\n\n` +
                         `• \`/checkbalance [User_ID]\`\n` +
                         `  (ইউজারের বর্তমান ব্যালেন্স চেক করতে)\n\n` +
                         `• \`/spaid [User_ID]\`\n` +
                         `  (ইউজারের লাইফটাইম পারচেস হিস্ট্রি দেখতে)\n\n\n` +
                         `👥 **3. USER & LIST MANAGEMENT**\n` +
                         `----------------------------------------\n` +
                         `• \`/mybotuser\`\n` +
                         `  (মোট কাস্টমার তালিকা ও লিস্ট স্ট্যাটাস দেখতে)\n\n` +
                         `• \`/addbot [User_ID]\`\n` +
                         `  (নতুন ইউজারকে বটের এক্সেস দিতে)\n\n` +
                         `• \`/removebot [User_ID]\`\n` +
                         `  (ইউজারের বটের এক্সেস বাতিল করতে)\n\n\n` +
                         `📋 **4. PRICE LIST ASSIGNMENT**\n` +
                         `----------------------------------------\n` +
                         `• \`/slist1 [User_ID]\` ➔ List 1 (VIP)\n` +
                         `• \`/slist2 [User_ID]\` ➔ List 2 (Wholesaler)\n` +
                         `• \`/slist3 [User_ID]\` ➔ List 3 (Reseller / Default)\n\n\n` +
                         `🛠️ **5. PRICE & PAYMENT SETUP**\n` +
                         `----------------------------------------\n` +
                         `• \`/getlist1\` / \`/getlist2\` / \`/getlist3\`\n` +
                         `  (নির্দিষ্ট লিস্টের প্রাইস দেখতে)\n\n` +
                         `• \`/setprice [1/2/3]\`\n` +
                         `  (ফুল রেট লিস্ট ইন্টারেক্টিভ আপডেট করতে)\n\n` +
                         `• \`/setitem [1/2/3] [প্যাকেজ] [দাম]\`\n` +
                         `  (একক আইটেম আপডেট করতে)\n\n` +
                         `• \`/setbkash\` | \`/setnagad\` | \`/setrocket [নম্বর]\`\n` +
                         `  (পেমেন্ট নম্বর সেট করতে)\n\n` +
                         `✨────────────────────────────────────────✨\n` +
                         `M𝗮𝗻𝗮𝗴𝗲𝗱 𝗯𝘆 : S𝗜𝗥 T𝗼𝗽𝘂𝗽™`;

        const msg = await ctx.reply(menuText, { parse_mode: 'Markdown' });
        await ctx.pinChatMessage(msg.message_id);
        await ctx.reply('✅ অ্যাডমিন ড্যাশবোর্ড ও কমান্ড লিস্টটি সফলভাবে পিন করা হয়েছে!', { parse_mode: 'Markdown' });
    } catch (e) {
        console.error('Pinmenu Error:', e);
        return ctx.reply('❌ চ্যাটে পিন করতে সমস্যা হয়েছে।');
    }
});

// --- সকল কমান্ড, ক্যালকুলেটর ও UID চেকার (বড়-ছোট সব হাতের অক্ষরে নির্ভুল রাউটিং) ---
bot.on('text', async (ctx) => {
    try {
        if (!ctx.message || typeof ctx.message.text !== 'string') return;
        const rawText = ctx.message.text;
        const text = rawText.trim();
        if (!text || text.startsWith('/')) {
            return;
        }

        // ১. শুধু stp / Stp / STP লিখলে কমান্ড লিস্ট
        // ✅ FIX: আগে এখানে `*` চিহ্নটি Markdown-এ বেজোড় হয়ে যেত, ফলে Telegram মেসেজ রিজেক্ট করত। এখন সব চিহ্ন ব্যাকটিকের ভিতরে।
        if (/^stp$/i.test(text)) {
            return await ctx.reply(
                `📜 **বটের সকল কমান্ড ও নির্দেশিকা:**\n\n` +
                `• \`srate\` - প্যাকেজ ও দামের তালিকা দেখুন\n` +
                `• \`snumber\` - পেমেন্ট নম্বর দেখুন\n` +
                `• \`sbalance\` - আপনার বর্তমান ব্যালেন্স দেখুন\n` +
                `• \`spaid\` - আপনার লাইফটাইম পারচেস হিস্ট্রি দেখুন\n` +
                `• \`stp [Player_ID] [প্যাকেজ]\` - BD অটো অর্ডার\n` +
                `• \`indostp [Player_ID] [প্যাকেজ]\` - Indo অর্ডার\n` +
                `• \`sverify [TrxID]\` - পেমেন্ট ভেরিফাই করুন\n` +
                `• শুধু \`UID\` পাঠালে - গেম নাম চেক হবে\n` +
                `• হিসাব পাঠালে (\`+ - * × ÷ /\`) - ক্যালকুলেট করবে`,
                { parse_mode: 'Markdown' }
            );
        }

        // ২. srate (যেকোনো কেসে)
        if (/^srate$/i.test(text)) {
            return await handleSrateCommand(ctx);
        }

        // ৩. snumber (যেকোনো কেসে)
        if (/^snumber$/i.test(text)) {
            return await handleSnumberCommand(ctx);
        }

        // ৪. sbalance (যেকোনো কেসে)
        if (/^sbalance$/i.test(text)) {
            return await handleSbalanceCommand(ctx);
        }

        // ৫. spaid [User_ID] (যেকোনো কেসে)
        const spaidMatch = text.match(/^spaid(?:\s+(\d+))?$/i);
        if (spaidMatch) {
            return await handleSpaidCommand(ctx, spaidMatch[1]);
        }

        // ৬. sverify [TrxID] (যেকোনো কেসে)
        const sverifyMatch = text.match(/^sverify(?:\s+(.*))?$/i);
        if (sverifyMatch) {
            return await handleSverifyCommand(ctx, sverifyMatch[1]);
        }

        // ৭. indostp [Player_ID] [Package] (যেকোনো কেসে)
        const indoMatch = text.match(/^indostp\s+(.+)/i);
        if (indoMatch) {
            return await handleIndoOrderCommand(ctx, indoMatch[1]);
        }

        // ৮. stp [Player_ID] [Package] (যেকোনো কেসে)
        const bdOrderMatch = text.match(/^stp\s+(.+)/i);
        if (bdOrderMatch) {
            return await handleBdOrderCommand(ctx, bdOrderMatch[1]);
        }

        // ৯. ক্যালকুলেটর চেক (+, -, *, ×, ÷, / এবং যোগ, বিয়োগ, গুণ, ভাগ)
        const calcResult = evaluateCalculatorExpression(text);
        if (calcResult) {
            const calcReply = `🧮 𝑺𝑰𝑹𝑻𝑶𝑷𝑼𝑷 𝑪𝑨𝑳𝑪𝑼𝑳𝑨𝑻𝑶𝑹 🧮\n` +
                              `✨────────────────────────✨\n\n` +
                              `📝 Calculation : ${calcResult.expression}\n` +
                              `   ➪ Result      : ${calcResult.result}\n\n` +
                              `✨────────────────────────✨\n` +
                              `M𝗮𝗻𝗮𝗴𝗲𝗱 𝗯𝘆 : S𝗜𝗥 T𝗼𝗽𝘂𝗽™`;

            return await ctx.reply(calcReply, { reply_to_message_id: ctx.message.message_id });
        }

        // ১০. শুধু UID চেক
        const uid = extractPureUID(text);
        if (uid) {
            const gameNickname = await checkFreeFireUID(uid);
            const uidReply = "```🔎🎮 𝑺𝑰𝑹𝑻𝑶𝑷𝑼𝑷 𝑼𝑰𝑫 𝑪𝑯𝑬𝑪𝑲𝑬𝑹 🎮\n" +
                             "✨────────────────────────✨\n\n" +
                             `👤 Game Name : ${gameNickname}\n` +
                             `🆔 UID       : ${uid}\n\n` +
                             "✨────────────────────────✨\n" +
                             "M𝗮𝗻𝗮𝗴𝗲𝗱 𝗯𝘆 : S𝗜𝗥 T𝗼𝗽𝘂𝗽™```";

            return await ctx.reply(uidReply, {
                parse_mode: 'Markdown',
                reply_to_message_id: ctx.message.message_id
            });
        }
    } catch (err) {
        console.error('Text Handler Error:', err);
    }
});

// কোনো হ্যান্ডলারে অপ্রত্যাশিত এরর হলেও যেন পোলিং বন্ধ না হয়
bot.catch((err, ctx) => {
    console.error(`Bot Handler Error (update ${ctx && ctx.update ? ctx.update.update_id : 'n/a'}):`, err);
});

// --- ২৪/৭ Long Polling Auto-Reconnect ও Watchdog ফাংশন (লুপ-মুক্ত ও স্থিতিশীল) ---

// 💓 পোলিং হার্টবিট ট্র্যাকার (টেলিগ্রাম থেকে মেসেজ আনার লুপ আসলেই চলছে কি না বোঝার জন্য)
let pollInFlightSince = 0;     // getUpdates চলমান থাকলে তার শুরুর সময়
let lastPollFinishedAt = 0;    // সর্বশেষ getUpdates শেষ হওয়ার সময়
let pollingStartedAt = 0;      // সর্বশেষ সফল পোলিং স্টার্টের সময়
let lastSoftRestartAt = 0;
let isHardRestartScheduled = false;
let lastConflictAlertAt = 0;
let launchFailureCount = 0;

// প্রতিবার নতুন কানেকশন (পুরনো মরা কানেকশনে আটকে থাকা রোধ করতে)
try {
    bot.telegram.options.agent = new https.Agent({ keepAlive: false });
} catch (e) {
    console.warn('Agent setup skipped:', e && e.message ? e.message : e);
}

// bot.telegram-এর সব কলে (getUpdates বাদে) ৬০ সেকেন্ড টাইমআউট
applyApiTimeout(bot.telegram);

// getUpdates কল ট্র্যাক করার র‍্যাপার
(function patchPollingHeartbeat() {
    const tg = bot.telegram;
    if (typeof tg.callApi !== 'function') return;
    const origCallApi = tg.callApi.bind(tg);
    tg.callApi = async (method, ...args) => {
        const isPoll = method === 'getUpdates';
        if (isPoll) pollInFlightSince = Date.now();
        try {
            return await origCallApi(method, ...args);
        } catch (e) {
            if (isPoll && e && e.name !== 'AbortError') {
                console.warn('⚠️ getUpdates error:', e.message || e);
            }
            throw e;
        } finally {
            if (isPoll) {
                pollInFlightSince = 0;
                lastPollFinishedAt = Date.now();
            }
        }
    };
})();

function hardRestartProcess(reason) {
    if (isHardRestartScheduled) return;
    isHardRestartScheduled = true;
    console.error(`💥 ${reason} — প্রসেস রিস্টার্ট করা হচ্ছে (Render নিজে আবার চালু করবে)...`);
    try {
        if (canPushToFirebase) pushDatabaseToFirebase(cachedDb, 1, 2);
    } catch (e) {}
    setTimeout(() => process.exit(1), 4000);
}

function noteLaunchFailure(isConflict) {
    if (isConflict) return;
    launchFailureCount++;
    if (launchFailureCount >= 6) {
        hardRestartProcess('পোলিং বারবার চালু হচ্ছে না');
    }
}

function stopBotSafely() {
    isStoppingIntentional = true;
    isBotPollingRunning = false;
    isLaunchingBot = false;
    if (bot && typeof bot.stop === 'function') {
        try {
            bot.stop('RECONNECT');
        } catch (e) {}
    }
    setTimeout(() => {
        isStoppingIntentional = false;
    }, 500);
}

function scheduleBotReconnect(delayMs = 3000, forceFreshStop = false) {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (isLaunchingBot || isBotPollingRunning) return;

    const safeDelay = Math.max(2000, Math.min(delayMs, 10000));
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (isBotPollingRunning || isLaunchingBot) return;
        if (forceFreshStop) {
            stopBotSafely();
            await new Promise((r) => setTimeout(r, 400));
        }
        await startBotPolling(false);
    }, safeDelay);
}

// পোলিং আটকে গেলে নরম রিস্টার্ট
function softRestartPolling(reason) {
    console.error(`🚨 পোলিং আটকে গেছে (${reason}) — অটো রিস্টার্ট করা হচ্ছে...`);
    lastSoftRestartAt = Date.now();
    pollingGeneration++;
    isBotPollingRunning = false;
    isLaunchingBot = false;
    pollInFlightSince = 0;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    isStoppingIntentional = true;
    try {
        bot.stop('WATCHDOG_RESTART');
    } catch (e) {}
    setTimeout(() => {
        isStoppingIntentional = false;
        startBotPolling(false);
    }, 1500);
}

// 💓 পোলিং হার্টবিট চেক — বট "চালু" দেখালেও আসলে মেসেজ আনছে কি না যাচাই করে
function checkPollingHeartbeat() {
    if (!isBotPollingRunning || isLaunchingBot || reconnectTimer || isHardRestartScheduled) return;
    const now = Date.now();
    if (now - pollingStartedAt < 120000) return;

    let stuckReason = null;
    if (pollInFlightSince > 0) {
        if (now - pollInFlightSince > 120000) {
            stuckReason = `getUpdates ${Math.round((now - pollInFlightSince) / 1000)} সেকেন্ড ধরে সাড়া দিচ্ছে না`;
        }
    } else {
        const lastActivity = Math.max(pollingStartedAt, lastPollFinishedAt);
        if (now - lastActivity > 180000) {
            stuckReason = `${Math.round((now - lastActivity) / 1000)} সেকেন্ড ধরে কোনো পোলিং রিকোয়েস্ট হয়নি`;
        }
    }
    if (!stuckReason) return;

    // ১০ মিনিটের মধ্যে আবার আটকালে সরাসরি প্রসেস রিস্টার্ট
    if (lastSoftRestartAt && now - lastSoftRestartAt < 10 * 60 * 1000) {
        return hardRestartProcess(stuckReason);
    }
    softRestartPolling(stuckReason);
}

async function startBotPolling(isInitialStart = false) {
    if (isLaunchingBot || isBotPollingRunning) return;
    isLaunchingBot = true;
    isStoppingIntentional = false;
    const currentGen = ++pollingGeneration;

    try {
        await bot.telegram.deleteWebhook({ drop_pending_updates: false });
        if (currentGen !== pollingGeneration) {
            isLaunchingBot = false;
            return;
        }

        let settled = false;

        const launchPromise = bot.launch({
            dropPendingUpdates: false,
            polling: {
                timeout: 30,
                limit: 100
            }
        });

        // ২.৫ সেকেন্ডের মধ্যে লঞ্চ ব্যর্থ না হলেই কেবল "চালু" ধরা হবে
        setTimeout(() => {
            if (!settled && currentGen === pollingGeneration) {
                settled = true;
                isBotPollingRunning = true;
                isLaunchingBot = false;
                pollingStartedAt = Date.now();
                launchFailureCount = 0;
                lastHealthCheckOk = Date.now();
                console.log(
                    isInitialStart
                        ? '🚀 Bot successfully started using Long Polling (24/7 Permanent Stable Mode)!'
                        : '🔄 Bot Long Polling connected and stable!'
                );
            }
        }, 2500);

        launchPromise
            .then(() => {
                settled = true;
                if (currentGen !== pollingGeneration) return;
                isBotPollingRunning = false;
                isLaunchingBot = false;
                if (!isStoppingIntentional) {
                    console.warn('⚠️ Long polling stopped unexpectedly. Reconnecting...');
                    scheduleBotReconnect(3000, false);
                }
            })
            .catch((err) => {
                settled = true;
                if (currentGen !== pollingGeneration) return;
                isBotPollingRunning = false;
                isLaunchingBot = false;
                if (isStoppingIntentional) return;

                const errMsg = err && err.message ? err.message : String(err);
                const isConflict = err && (err.code === 409 || (err.response && err.response.error_code === 409) || errMsg.includes('409'));
                if (!isConflict) {
                    console.error('❌ Long polling error:', errMsg);
                } else {
                    console.warn('⚠️ 409 Conflict: একই BOT_TOKEN দিয়ে আরেকটি ইনস্ট্যান্স চলছে কি না চেক করুন।');
                    const nowTs = Date.now();
                    if (nowTs - lastConflictAlertAt > 60 * 60 * 1000) {
                        lastConflictAlertAt = nowTs;
                        bot.telegram.sendMessage(
                            ADMIN_ID,
                            '⚠️ সতর্কতা: একই BOT_TOKEN দিয়ে আরেকটি জায়গায় (পুরনো Render সার্ভিস / কম্পিউটার / অন্য হোস্টিং) বট চালু আছে। শুধু একটি জায়গায় চালু রাখুন, নইলে বট মাঝে মাঝে রেসপন্স করবে না।'
                        ).catch(() => {});
                    }
                }
                noteLaunchFailure(isConflict);
                scheduleBotReconnect(4000, false);
            });
    } catch (err) {
        if (currentGen !== pollingGeneration) return;
        isBotPollingRunning = false;
        isLaunchingBot = false;
        console.error('Bot Launch Error:', err && err.message ? err.message : err);
        noteLaunchFailure(false);
        scheduleBotReconnect(4000, false);
    }
}

// --- HTTP সার্ভার শুধুমাত্র /ping এবং রেন্ডার সচল রাখার জন্য ---
const server = http.createServer((req, res) => {
    try {
        if (req.url === '/' || req.url === '/ping') {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'keep-alive' });
            return res.end('OK');
        } else {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Bot is running live via Long Polling (24/7 Stable Mode)!');
        }
    } catch (err) {
        console.error('Server Request Error:', err);
        try {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Internal Server Error');
        } catch (e) {}
    }
});

server.listen(PORT, async () => {
    console.log(`HTTP Server listening on port ${PORT}`);

    try {
        await bot.telegram.deleteWebhook({ drop_pending_updates: false });
    } catch (err) {
        console.error('Initial deleteWebhook warning:', err && err.message ? err.message : err);
    }

    // ✅ বট মেসেজ নেওয়া শুরুর আগেই Firebase থেকে আসল ডেটা (প্রাইস, ব্যালেন্স) লোড করে নেওয়া হচ্ছে
    await initialFirebaseLoad();

    await startBotPolling(true);

    // পিরিয়ডিক Firebase সিঙ্ক (প্রতি ৫ মিনিট) + লোড ব্যর্থ থাকলে প্রতি ৩০ সেকেন্ডে রিট্রাই
    setInterval(() => { syncDataFromFirebase(); }, 5 * 60 * 1000);
    setInterval(() => {
        if (!canPushToFirebase) syncDataFromFirebase();
    }, 30 * 1000);

    // সেলফ-পিং লজিক ও পোলিং হেলথ Watchdog
    setInterval(() => {
        https.get(`${RENDER_URL}/ping`, (res) => {
            res.on('data', () => {});
        }).on('error', () => {});

        bot.telegram.getMe()
            .then(() => {
                lastHealthCheckOk = Date.now();
                if (!isBotPollingRunning && !isLaunchingBot && !reconnectTimer) {
                    scheduleBotReconnect(2500, false);
                }
            })
            .catch(() => {
                if (!isBotPollingRunning && !isLaunchingBot && !reconnectTimer) {
                    scheduleBotReconnect(3500, false);
                }
            });
    }, 45 * 1000);

    // 💓 পোলিং হার্টবিট চেক (প্রতি ২০ সেকেন্ডে)
    setInterval(checkPollingHeartbeat, 20 * 1000);

    // 📋 প্রতি ৫ মিনিটে লগে স্ট্যাটাস (সমস্যা ধরতে সুবিধা)
    setInterval(() => {
        const now = Date.now();
        console.log(
            `💓 STATUS polling=${isBotPollingRunning} ` +
            `inFlight=${pollInFlightSince ? Math.round((now - pollInFlightSince) / 1000) + 's' : 'no'} ` +
            `lastPollEnd=${lastPollFinishedAt ? Math.round((now - lastPollFinishedAt) / 1000) + 's ago' : 'never'} ` +
            `firebaseReady=${canPushToFirebase}`
        );
    }, 5 * 60 * 1000);
});

process.once('SIGINT', () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    stopBotSafely();
});
process.once('SIGTERM', () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    stopBotSafely();
});
