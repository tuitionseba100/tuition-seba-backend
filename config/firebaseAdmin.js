const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getMessaging: getAdminMessaging } = require('firebase-admin/messaging');

let initialized = false;
let warnedMissing = false;

function initFirebaseAdmin() {
    if (initialized || getApps().length > 0) {
        initialized = true;
        return true;
    }

    try {
        let credentialConfig = null;

        if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
            const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
            if (parsed.private_key) {
                parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
            }
            credentialConfig = cert(parsed);
        } else if (
            process.env.FIREBASE_PROJECT_ID &&
            process.env.FIREBASE_CLIENT_EMAIL &&
            process.env.FIREBASE_PRIVATE_KEY
        ) {
            credentialConfig = cert({
                projectId: process.env.FIREBASE_PROJECT_ID.trim(),
                clientEmail: process.env.FIREBASE_CLIENT_EMAIL.trim(),
                privateKey: process.env.FIREBASE_PRIVATE_KEY
                    .trim()
                    .replace(/^["']|["']$/g, '')
                    .replace(/\\n/g, '\n'),
            });
        }

        if (!credentialConfig) {
            if (!warnedMissing) {
                console.warn('[Firebase] Service account credentials not set — push notifications disabled.');
                warnedMissing = true;
            }
            return false;
        }

        initializeApp({ credential: credentialConfig });
        initialized = true;
        console.log('[Firebase] Admin SDK initialized.');
        return true;
    } catch (err) {
        console.error('[Firebase] Failed to initialize Admin SDK:', err.message);
        return false;
    }
}

function getMessaging() {
    return initFirebaseAdmin() ? getAdminMessaging() : null;
}

module.exports = { initFirebaseAdmin, getMessaging };
