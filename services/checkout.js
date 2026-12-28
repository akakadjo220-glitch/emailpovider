// ═══════════════════════════════════════════════════════════════════════════
// ─── CHECKOUT CÔTÉ SERVEUR ────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
// Le navigateur ne décide plus de rien : prix, stock, confirmation de paiement
// et émission des billets sont faits ici et dans les fonctions SQL
// create_order / finalize_order / release_order (migration phase 1a).
//
// Un paiement n'est considéré comme réussi qu'après vérification serveur à
// serveur auprès de l'opérateur (API de statut), jamais sur la seule parole du
// navigateur. Les webhooks ne font que déclencher cette vérification.
// ═══════════════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const { ticketEmailHtml, firstName } = require('./ticketEmail');

// E-mails jetables (Yopmail…). Liste publique CC0 : github.com/disposable-email-domains/disposable-email-domains
// shortcut: copie du 2026-12-23, à remplacer par la version récente si de nouveaux domaines passent.
const DISPOSABLE_DOMAINS = new Set(require('fs').readFileSync(require('path').join(__dirname, 'disposableDomains.txt'), 'utf8').split(/\s+/).filter(Boolean));
/** Vrai aussi pour un sous-domaine (x.yopmail.com). */
const isDisposable = email => email.split('@')[1].split('.').some((_, i, parts) => DISPOSABLE_DOMAINS.has(parts.slice(i).join('.')));

// Faux opérateur pour les tests de charge : paiement « confirmé » sans argent.
// N'activer QUE sur un environnement de test (ALLOW_TEST_PAYMENTS=true).
const TEST_PAYMENTS_ENABLED = process.env.ALLOW_TEST_PAYMENTS === 'true';
const PROVIDERS = ['jeko', 'paystack', 'pawapay', 'feexpay', 'intouch', 'paydunya', ...(TEST_PAYMENTS_ENABLED ? ['loadtest'] : [])];
// Jeko : pas de bac à sable, chaque appel déplace de l'argent réel.
const JEKO_API = 'https://api.jeko.africa/partner_api';
const JEKO_METHODS = ['wave', 'orange', 'mtn', 'moov', 'djamo', 'jeko'];
const SITE_URL = (process.env.SITE_URL || 'https://babipass.com').replace(/\/$/, '');
const VERIFY_MIN_INTERVAL_MS = 4000;
const ORDER_TTL_MINUTES = 15;

const CHECKOUT_ERRORS = {
    EVENT_NOT_ON_SALE: "Cet événement n'est pas en vente.",
    SALES_CLOSED: 'La billetterie de cet événement est fermée.',
    SOLD_OUT: "Il n'y a plus assez de places pour cette catégorie.",
    INVALID_QUANTITY: 'Quantité invalide.',
    INVALID_ITEMS: 'Panier invalide.',
    INVALID_PAYMENT_MODE: 'Mode de paiement invalide.',
    CAMPAIGN_NOT_ACTIVE: "Cette collecte n'accepte plus de contributions.",
    INVALID_AMOUNT: 'Montant invalide (minimum 100).',
    NOTHING_TO_PAY: 'Aucun paiement en attente pour ce billet.',
    INSTALLMENT_PENDING: 'Un paiement de tranche est déjà en cours pour ce billet. Patientez quelques minutes.',
    INSTALLMENT_UNAVAILABLE: "Le paiement en plusieurs fois n'est pas proposé pour cet événement.",
    INSTALLMENT_DEFAULTED: "Échéance dépassée : ce billet a été annulé. Les sommes versées vous ont été rendues en avoir (code envoyé par WhatsApp ou e-mail).",
    CREDIT_INVALID: 'Code avoir inconnu ou déjà utilisé.',
    CREDIT_FULL_ONLY: "L'avoir s'utilise pour un paiement en une fois.",
    NOT_EVENT_ORGANIZER: "Cet événement ne vous appartient pas.",
    INVALID_CATEGORY: 'Catégorie de billet invalide.',
    VENUE_CAPACITY_REQUIRED: "Indiquez d'abord la capacité autorisée du lieu (Modifier l'événement → Billets) avant d'imprimer des billets physiques.",
    PHYSICAL_QUOTA_EXCEEDED: "Plus assez de places dans cette catégorie : billets en ligne et physiques ensemble ne peuvent pas dépasser la quantité prévue. Réduisez le lot ou augmentez la catégorie (dans la limite de la capacité du lieu).",
    POS_CREDIT_EXHAUSTED: "Crédit guichet épuisé : l'organisateur doit recharger son crédit pour continuer les ventes en espèces.",
    FREE_ONLINE_ONLY: 'Les billets de cet événement gratuit se prennent en ligne, sur la page de l\'événement.',
    FREE_NOT_ENABLED: "Le prix de ce billet n'est pas encore fixé par l'organisateur.",
    FREE_CREDIT_EXHAUSTED: "Les inscriptions sont en pause pour le moment. Réessayez plus tard ou contactez l'organisateur.",
    OFFER_CREDIT_EXHAUSTED: 'Solde et crédit insuffisants pour la commission de ces billets. Rechargez votre crédit dans « Équipe & guichets ».',
    OFFER_FREE_EVENT: "Cet événement est déjà gratuit : partagez simplement son lien.",
    AGENT_NOT_POS: "Ce compte agent n'est pas autorisé à vendre au guichet.",
    AGENT_WRONG_EVENT: "Cet événement n'est pas attribué à votre guichet.",
    CASH_SALE_NOT_FOUND: 'Vente introuvable.',
    CASH_SALE_ALREADY_CANCELLED: 'Cette vente est déjà annulée.',
    CASH_SALE_TOO_OLD: "Plus de 30 minutes après la vente : demandez à l'organisateur de l'annuler.",
    CASH_SALE_CASH_REMITTED: "Le cash de cette vente a déjà été remis : demandez à l'organisateur de l'annuler.",
    CASH_SALE_EVENT_STARTED: "L'événement a commencé : la vente ne peut plus être annulée.",
    CASH_SALE_TICKET_USED: 'Un billet de cette vente a déjà été scanné : annulation impossible.',
    PENDING_LIMIT: 'Vous avez déjà 3 commandes en attente de paiement pour cet événement. Terminez-en une ou réessayez dans quelques minutes.',
};

function registerCheckoutRoutes(app, { supabase, getSetting, enqueueEmail, rateLimit, admission, metrics, getAuthenticatedUser, onJekoTransfer, createOtp, sendOtp, verifyOtp, isAdminRequest }) {
    if (TEST_PAYMENTS_ENABLED) {
        console.warn('🚨🚨 ALLOW_TEST_PAYMENTS=true : le faux opérateur « loadtest » émet des billets SANS paiement. Ne JAMAIS activer en production. 🚨🚨');
    }
    const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || '').replace(/\/$/, '');
    const CALLBACK_SECRET = process.env.PAYMENT_CALLBACK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!PUBLIC_API_URL) {
        console.warn('⚠️  PUBLIC_API_URL non défini : les callbacks FeexPay / InTouch / PayDunya ne pourront pas joindre le serveur.');
    }

    // Plafond par IP volontairement large : un opérateur mobile (CGNAT) partage une IP
    // entre des milliers d'acheteurs ; la charge est régulée par la salle d'attente.
    const checkoutLimiter = rateLimit({
        prefix: 'checkout',
        windowMs: 15 * 60 * 1000,
        max: Number(process.env.CHECKOUT_MAX_PER_IP || 300),
        message: { success: false, error: 'Trop de tentatives de commande. Réessayez plus tard.' },
        standardHeaders: true,
        legacyHeaders: false,
    });

    // ─── Utilitaires ─────────────────────────────────────────────────────
    function callbackToken(orderId) {
        return crypto.createHmac('sha256', CALLBACK_SECRET).update(`order-callback:${orderId}`).digest('hex').slice(0, 40);
    }

    function safeEqual(a, b) {
        const bufA = Buffer.from(String(a || ''));
        const bufB = Buffer.from(String(b || ''));
        return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
    }

    function callbackUrl(provider, orderId) {
        return `${PUBLIC_API_URL}/api/webhooks/payments/${provider}/${orderId}?t=${callbackToken(orderId)}`;
    }

    // Position de l'acheteur : ville approximative (IP) et commune choisie (id du référentiel communes).
    // On ne garde que ces champs, bornés : le corps de la requête vient du navigateur.
    function cleanBuyerLocation(loc) {
        if (!loc || typeof loc !== 'object') return null;
        const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
        const str = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null);
        const out = { lat: num(loc.lat), lng: num(loc.lng), city: str(loc.city), country: str(loc.country) };
        if (Number.isInteger(loc.commune_id) && loc.commune_id > 0 && loc.commune_id < 32768) out.commune_id = loc.commune_id;
        return out.lat === null && !out.city && !out.commune_id ? null : out;
    }
    console.assert(cleanBuyerLocation({ lat: 5.3, lng: -4, city: 'Abidjan', commune_id: 6, x: 'y'.repeat(9e3) }).commune_id === 6
        && cleanBuyerLocation({ commune_id: '6' }) === null && cleanBuyerLocation('a') === null, 'cleanBuyerLocation');

    function isUuid(value) {
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
    }

    function mapSqlError(err) {
        const message = String(err?.message || '');
        // Pause après trop d'essais : secondes restantes, affichées en décompte par le site.
        const wait = message.match(/BUYER_WAIT:(\d+)/);
        if (wait) return { status: 409, error: "Trop d'essais d'achat à la suite. Réessayez dans quelques minutes.", code: 'BUYER_WAIT', retryAfter: Number(wait[1]) };
        // Limite par acheteur : le message de la base donne déjà les chiffres (réglables par l'admin).
        const limit = message.match(/BUYER_LIMIT: (.+)/);
        if (limit) return { status: 409, error: limit[1].trim(), code: 'BUYER_LIMIT' };
        const code = Object.keys(CHECKOUT_ERRORS).find(k => message.includes(k));
        if (!code) return null;
        const status = code === 'PENDING_LIMIT' ? 429
            : ['SOLD_OUT', 'PHYSICAL_QUOTA_EXCEEDED', 'INSTALLMENT_PENDING', 'POS_CREDIT_EXHAUSTED', 'FREE_CREDIT_EXHAUSTED'].includes(code) || code.startsWith('CASH_SALE_') ? 409
            : ['NOT_EVENT_ORGANIZER', 'AGENT_NOT_POS', 'AGENT_WRONG_EVENT'].includes(code) ? 403 : 400;
        return { status, error: CHECKOUT_ERRORS[code], code };
    }

    function cleanPaymentInput(provider, payment = {}) {
        const phone = String(payment.phone || '').replace(/[^\d+]/g, '');
        // Jeko : le client paie sur la page Jeko, seul le moyen choisi compte.
        if (provider === 'jeko') return JEKO_METHODS.includes(payment.network) ? { phone, network: payment.network } : null;
        // Paystack (popup) et le faux opérateur de test n'ont pas besoin de numéro Mobile Money.
        if (provider !== 'paystack' && provider !== 'loadtest' && !/^\+?\d{8,15}$/.test(phone)) return null;
        return {
            phone,
            network: payment.network ? String(payment.network).slice(0, 64) : undefined,
            countryCode: payment.countryCode ? String(payment.countryCode).slice(0, 4) : undefined,
        };
    }

    // Numéro bloqué après des paiements refusés en série (5 en 1 h) : répond 429 et renvoie true.
    async function payerBlocked(res, paymentInput) {
        if (!paymentInput?.phone) return false;
        const { data: until } = await supabase.rpc('payer_blocked_until', { p_phone: paymentInput.phone });
        if (!until) return false;
        const at = new Date(until).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Abidjan' });
        res.status(429).json({ success: false, code: 'PAYER_BLOCKED', error: `Trop de paiements refusés avec ce numéro. Réessayez après ${at} ou choisissez un autre moyen de paiement.` });
        return true;
    }

    // Avant le paiement : un échec doit trouver le numéro déjà noté sur la commande.
    async function recordCheckout(orderId, termsVersion, paymentInput, source) {
        const { error } = await supabase.rpc('order_record_checkout', {
            p_order_id: orderId,
            p_terms_version: typeof termsVersion === 'string' ? termsVersion.slice(0, 64) : null,
            p_payer_phone: paymentInput?.phone || null,
            // Provenance du lien (?src=…), validée en base.
            p_source: typeof source === 'string' ? source.slice(0, 32) : null,
        });
        if (error) console.warn('[Checkout] Notes de commande non enregistrées:', error.message);
    }

    /**
     * Lance le paiement d'une commande déjà créée et répond au navigateur.
     * En cas de refus de l'opérateur, la commande est libérée.
     */
    async function startPayment(res, order, provider, payment) {
        let initiated;
        try {
            initiated = await initiate[provider](order, payment);
        } catch (initErr) {
            await supabase.rpc('release_order', { p_order_id: order.id, p_status: 'failed', p_reason: initErr.message });
            return res.status(502).json({ success: false, error: initErr.message });
        }
        // L'opérateur choisi (wave, orange…) sert au suivi des abandons par moyen de paiement.
        const network = payment?.network ? String(payment.network).slice(0, 64) : null;
        const { error: refError } = await supabase.from('orders')
            .update({ provider_ref: initiated.providerRef, ...(network && { meta: { ...(order.meta || {}), network } }) })
            .eq('id', order.id);
        if (refError) throw refError;

        return res.status(201).json({ success: true, order: orderBody(order, provider), payment: initiated.client });
    }

    function orderBody(order, provider) {
        return {
            id: order.id,
            token: order.public_token,
            kind: order.kind || 'tickets',
            amount_due: Number(order.amount_due),
            total_amount: Number(order.total_amount),
            currency: order.currency,
            quantity: order.quantity,
            expires_at: order.expires_at,
            provider,
            installment: order.meta?.installment || null,
        };
    }

    /** Commande entièrement couverte par un avoir : billets émis sans passer par un opérateur. */
    async function payWithCredit(res, order) {
        if (Number(order.amount_due) !== 0) {
            await supabase.rpc('release_order', { p_order_id: order.id, p_status: 'failed', p_reason: 'Avoir insuffisant' });
            return res.status(400).json({ success: false, error: "L'avoir ne couvre pas tout : choisissez un moyen de paiement pour le reste.", code: 'CREDIT_INSUFFICIENT' });
        }
        const providerRef = `credit:${order.id}`;
        const { error } = await supabase.from('orders').update({ provider_ref: providerRef }).eq('id', order.id);
        if (error) throw error;
        // En cas d'échec ici, la réconciliation la finalise (verify.credit).
        await finalize({ ...order, provider_ref: providerRef }, { amount: 0, currency: order.currency }, 'credit');
        return res.status(201).json({ success: true, order: orderBody(order, 'credit'), payment: { paid: true } });
    }

    async function fetchJson(url, options = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        try {
            const response = await fetch(url, { ...options, signal: controller.signal });
            const text = await response.text();
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
            return { ok: response.ok, status: response.status, data };
        } finally {
            clearTimeout(timer);
        }
    }

    // ─── PawaPay : code opérateur et numéro au format attendu ────────────────
    // Le site envoie un choix lisible (« WAVE_CI », « ORANGE_CI »…) et le numéro
    // tel que saisi (« 0700000000 »). PawaPay attend son propre code opérateur
    // (pays en 3 lettres, ex. MTN_MOMO_ZMB) et le numéro international sans « + ».
    // On lit les opérateurs réellement activés sur le compte (GET /active-conf,
    // mis en cache 1 h) plutôt que de deviner leurs codes.
    const PAWAPAY_COUNTRIES = {
        CI: { iso3: 'CIV', dial: '225' }, SN: { iso3: 'SEN', dial: '221' }, CM: { iso3: 'CMR', dial: '237' },
        BJ: { iso3: 'BEN', dial: '229' }, TG: { iso3: 'TGO', dial: '228' }, ML: { iso3: 'MLI', dial: '223' },
        BF: { iso3: 'BFA', dial: '226' }, GA: { iso3: 'GAB', dial: '241' }, CD: { iso3: 'COD', dial: '243' },
    };
    let pawapayConf = { at: 0, value: null };

    async function pawapayActiveConf(baseUrl, token) {
        if (pawapayConf.value && Date.now() - pawapayConf.at < 60 * 60 * 1000) return pawapayConf.value;
        const { ok, data } = await fetchJson(`${baseUrl}/active-conf`, { headers: { Authorization: `Bearer ${token}` } });
        if (!ok || !Array.isArray(data?.countries)) return pawapayConf.value; // garder l'ancienne si PawaPay ne répond pas
        pawapayConf = { at: Date.now(), value: data };
        return data;
    }

    // ─── Moyens de paiement réellement utilisables ──────────────────────────
    // Un moyen est proposé seulement s'il est activé dans l'admin (payment_toggles)
    // ET que ses clés sont saisies : jamais de bouton qui mène à une erreur.
    // La vérification des paiements déjà lancés n'en dépend pas.
    const PROVIDER_READY = {
        jeko: c => !!(c?.apiKey && c?.apiKeyId && c?.storeId),
        paystack: c => !!(c?.publicKey && c?.secretKey),
        pawapay: c => !!c?.jwtToken,
        feexpay: c => !!(c?.shopId && c?.token),
        intouch: c => !!(c?.partnerId && c?.login && c?.password),
        paydunya: c => !!(c?.masterKey && c?.privateKey && c?.token),
    };
    let availability = { at: 0, value: null };

    async function availablePayments() {
        if (availability.value && Date.now() - availability.at < 30 * 1000) return availability.value;
        const toggles = (await getSetting('payment_toggles')) || {};
        const configs = {};
        const providers = {};
        await Promise.all(Object.entries(PROVIDER_READY).map(async ([id, ready]) => {
            configs[id] = await getSetting(`${id}_config`);
            providers[id] = toggles[id] !== false && ready(configs[id]);
        }));
        if (TEST_PAYMENTS_ENABLED) providers.loadtest = true;
        const value = {
            providers,
            // Paystack peut aussi encaisser le Mobile Money (Wave, Orange…) dans sa
            // fenêtre ; « mobileMoney: false » dans paystack_config le désactive.
            paystackMobileMoney: providers.paystack && configs.paystack?.mobileMoney !== false,
        };
        availability = { at: Date.now(), value };
        return value;
    }

    async function providerUnavailable(res, provider) {
        const { providers } = await availablePayments();
        if (providers[provider]) return false;
        res.status(400).json({ success: false, code: 'PROVIDER_UNAVAILABLE', error: "Ce moyen de paiement n'est pas disponible pour le moment. Choisissez-en un autre." });
        return true;
    }

    async function resolvePawapayTarget(baseUrl, token, payment) {
        const requested = String(payment.network || 'ORANGE_CI').toUpperCase();
        const [operator, countryCode = 'CI'] = requested.split('_');
        const country = PAWAPAY_COUNTRIES[countryCode] || PAWAPAY_COUNTRIES.CI;

        let digits = String(payment.phone || '').replace(/\D/g, '');
        if (!digits.startsWith(country.dial)) digits = country.dial + digits; // CI : 225 + 10 chiffres (0 inclus)

        let correspondent = requested;
        try {
            const conf = await pawapayActiveConf(baseUrl, token);
            const list = (conf?.countries || []).find(c => c.country === country.iso3)?.correspondents || [];
            const canDeposit = c => !c.operationTypes || c.operationTypes.some(o => o.operationType === 'DEPOSIT');
            const exact = list.find(c => c.correspondent === requested);
            const byOperator = list.find(c => c.correspondent.startsWith(`${operator}_`) && canDeposit(c));
            if (exact || byOperator) correspondent = (exact || byOperator).correspondent;
            else if (list.length) throw new Error(`Ce moyen de paiement n'est pas disponible pour le moment. Choisissez-en un autre.`);
        } catch (err) {
            if (err.message.startsWith('Ce moyen')) throw err;
            console.error('[PawaPay] Configuration active illisible :', err.message);
        }
        return { correspondent, msisdn: digits };
    }

    async function getOrder(orderId) {
        const { data, error } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
        if (error) throw error;
        return data;
    }

    const jekoHeaders = config => ({ 'X-API-KEY': config.apiKey, 'X-API-KEY-ID': config.apiKeyId });

    // ─── Initiation du paiement, par opérateur ───────────────────────────
    // Retourne { providerRef, client } ; client = données utiles au navigateur.
    const initiate = {
        // Paiement sur la page Jeko (Wave, Orange, MTN, Moov, Djamo) ; le navigateur l'ouvre dans un onglet.
        async jeko(order, payment) {
            const config = await getSetting('jeko_config');
            if (!config?.apiKey || !config?.apiKeyId || !config?.storeId) throw new Error('Configuration Jeko manquante.');
            // Retour dans le même onglet : la page lit le statut avec le jeton de la commande (lecture seule).
            const back = ok => `${SITE_URL}/paiement-termine?order=${order.id}&t=${encodeURIComponent(order.public_token)}&ok=${ok}`;
            const { ok, data } = await fetchJson(`${JEKO_API}/payment_requests`, {
                method: 'POST',
                headers: { ...jekoHeaders(config), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    storeId: config.storeId,
                    // En centimes, multiple de 100 (le franc CFA n'a pas de subdivision) ; arrondi au-dessus
                    // pour ne jamais payer moins que le dû (finalize_order le refuserait).
                    amountCents: Math.ceil(Number(order.amount_due)) * 100,
                    currency: 'XOF',
                    reference: order.id,
                    paymentDetails: { type: 'redirect', data: { paymentMethod: payment.network, successUrl: back(1), errorUrl: back(0) } },
                }),
            });
            if (!ok || !data?.id || !data?.redirectUrl) {
                console.error('[Jeko] Demande de paiement refusée :', data);
                throw new Error("Le paiement n'a pas pu démarrer. Réessayez ou choisissez un autre moyen.");
            }
            return { providerRef: data.id, client: { redirectUrl: data.redirectUrl, message: 'Finalisez le paiement sur la page Jeko.' } };
        },

        async paystack(order) {
            const config = await getSetting('paystack_config');
            if (!config?.publicKey || !config?.secretKey) throw new Error('Configuration Paystack manquante.');
            return {
                providerRef: order.id,
                client: {
                    publicKey: config.publicKey,
                    reference: order.id,
                    amount: Math.round(Number(order.amount_due) * 100),
                    currency: order.currency,
                    email: order.buyer_email || `client_${order.id.slice(0, 8)}@babipass.com`,
                },
            };
        },

        async loadtest(order) {
            if (!TEST_PAYMENTS_ENABLED) throw new Error('Opérateur de test désactivé.');
            return { providerRef: order.id, client: { message: 'Paiement de test (aucun débit).' } };
        },

        async pawapay(order, payment) {
            const config = await getSetting('pawapay_config');
            if (!config?.jwtToken) throw new Error('Configuration PawaPay manquante.');
            const baseUrl = config.baseUrl || 'https://api.pawapay.cloud';
            const { correspondent, msisdn } = await resolvePawapayTarget(baseUrl, config.jwtToken, payment);
            // depositId = id de la commande (UUID exigé par PawaPay) → idempotence naturelle.
            const { ok, data } = await fetchJson(`${baseUrl}/deposits`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.jwtToken}` },
                body: JSON.stringify({
                    depositId: order.id,
                    amount: String(Math.round(Number(order.amount_due))),
                    currency: order.currency,
                    correspondent,
                    payer: { type: 'MSISDN', address: { value: msisdn } },
                    statementDescription: 'Billet Babipass', // relevé Mobile Money : 4 à 22 caractères, sans accent
                }),
            });
            if (!ok || !data?.depositId || data.status === 'REJECTED') {
                console.error('[PawaPay] Initiation refusée:', data);
                throw new Error(data?.rejectionReason?.rejectionMessage || data?.message || 'Paiement PawaPay refusé.');
            }
            return { providerRef: order.id, client: { message: 'Veuillez confirmer le paiement sur votre téléphone.' } };
        },

        async feexpay(order, payment) {
            const config = await getSetting('feexpay_config');
            if (!config?.shopId || !config?.token) throw new Error('Configuration FeexPay manquante.');
            const { ok, data } = await fetchJson('https://api.feexpay.me/api/transactions/requesttopay', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
                body: JSON.stringify({
                    shop_id: config.shopId,
                    token: config.token,
                    amount: Math.round(Number(order.amount_due)),
                    phone_number: payment.phone,
                    network: payment.network || 'MTN',
                    currency: order.currency,
                    callback_url: callbackUrl('feexpay', order.id),
                    description: `Babipass commande ${order.id.slice(0, 8)}`,
                    custom_id: order.id,
                }),
            });
            const ref = data?.reference || data?.id;
            if (!ok || !ref) {
                console.error('[FeexPay] Initiation refusée:', data);
                throw new Error(data?.message || 'Paiement FeexPay refusé.');
            }
            return { providerRef: String(ref), client: { message: 'Veuillez valider le paiement sur votre téléphone.' } };
        },

        async intouch(order, payment) {
            const config = await getSetting('intouch_config');
            if (!config?.partnerId || !config?.login || !config?.password) throw new Error('Configuration InTouch manquante.');
            const { ok, data } = await fetchJson('https://api.gfrontinch.com/GEP/rest/api/collectMoney', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', login_api: config.login, password_api: config.password },
                body: JSON.stringify({
                    idFromClient: order.id,
                    additionnalInfos: { recipientEmail: '', recipientFirstName: 'Babipass', recipientLastName: 'Client', destinataire: payment.phone },
                    amount: String(Math.round(Number(order.amount_due))),
                    callback: callbackUrl('intouch', order.id),
                    recipientNumber: payment.phone,
                    serviceCode: payment.network || 'ORANGE_MONEY_CI',
                    partner_id: config.partnerId,
                    login_api: config.login,
                    password_api: config.password,
                }),
            });
            if (!ok || !(data?.status === 'SUCCESSFUL' || data?.status === 'PENDING' || data?.code === '000' || data?.idFromGU)) {
                console.error('[InTouch] Initiation refusée:', data);
                throw new Error(data?.message || "L'API InTouch a rejeté la transaction.");
            }
            return { providerRef: order.id, client: { message: 'Veuillez confirmer le paiement sur votre téléphone.' } };
        },

        async paydunya(order, payment) {
            const config = await getSetting('paydunya_config');
            if (!config?.masterKey || !config?.privateKey || !config?.token) throw new Error('Configuration PayDunya manquante.');
            const headers = {
                'Content-Type': 'application/json',
                'PAYDUNYA-MASTER-KEY': config.masterKey,
                'PAYDUNYA-PRIVATE-KEY': config.privateKey,
                'PAYDUNYA-TOKEN': config.token,
            };
            const invoice = await fetchJson('https://app.paydunya.com/api/v1/checkout-invoice/create', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    invoice: { total_amount: Math.round(Number(order.amount_due)), description: `Babipass commande ${order.id.slice(0, 8)}` },
                    store: { name: 'Babipass' },
                    actions: { callback_url: callbackUrl('paydunya', order.id) },
                    custom_data: { order_id: order.id },
                }),
            });
            if (!invoice.ok || invoice.data?.response_code !== '00' || !invoice.data?.token) {
                console.error('[PayDunya] Facture refusée:', invoice.data);
                throw new Error(invoice.data?.response_text || 'Erreur création facture PayDunya.');
            }
            const softPay = await fetchJson('https://app.paydunya.com/api/v1/softpay/process', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    invoice_token: invoice.data.token,
                    payment_token: payment.network || 'orange-money-senegal',
                    phone_number: payment.phone,
                    country_code: payment.countryCode || 'sn',
                }),
            });
            if (!softPay.ok || !(softPay.data?.response_code === '00' || softPay.data?.success)) {
                console.error('[PayDunya] SoftPay refusé:', softPay.data);
                throw new Error(softPay.data?.response_text || 'Erreur SoftPay PayDunya.');
            }
            return { providerRef: invoice.data.token, client: { message: 'Veuillez confirmer le paiement sur votre téléphone.' } };
        },
    };

    // ─── Vérification du paiement, par opérateur ─────────────────────────
    // Retourne { state: 'paid'|'failed'|'pending', amount?, currency? }.
    const verify = {
        // Commande réglée entièrement par avoir : rien à encaisser (finalisée tout de suite, ou ici en secours).
        async credit(order) {
            return Number(order.amount_due) === 0 ? { state: 'paid', amount: 0, currency: order.currency } : { state: 'failed' };
        },
        async jeko(order) {
            const config = await getSetting('jeko_config');
            if (!config?.apiKey || !order.provider_ref) return { state: 'pending' };
            const { ok, data } = await fetchJson(`${JEKO_API}/payment_requests/${encodeURIComponent(order.provider_ref)}`, {
                headers: jekoHeaders(config),
            });
            if (!ok || !data) return { state: 'pending' };
            if (data.status === 'success') {
                const amount = data.transaction?.amount; // { amount, currency }, en centimes comme amountCents
                const cents = Number(typeof amount === 'object' ? amount?.amount : amount);
                if (!Number.isFinite(cents)) return { state: 'pending' };
                return { state: 'paid', amount: cents / 100, currency: order.currency };
            }
            // « error » après simple expiration n'est pas définitif : une validation déjà lancée
            // chez l'opérateur peut encore aboutir. La commande expire alors chez nous et reste revérifiée.
            if (data.status === 'error' && !/expired/i.test(String(data.errorReason || ''))) return { state: 'failed' };
            return { state: 'pending' };
        },

        // Virement bancaire (Babipass Business) : seul l'admin le confirme, après lecture du relevé.
        async virement() {
            return { state: 'pending' };
        },

        async loadtest(order) {
            if (!TEST_PAYMENTS_ENABLED) return { state: 'pending' };
            return { state: 'paid', amount: Number(order.amount_due), currency: order.currency };
        },

        async paystack(order) {
            const config = await getSetting('paystack_config');
            if (!config?.secretKey) return { state: 'pending' };
            const { ok, data } = await fetchJson(`https://api.paystack.co/transaction/verify/${encodeURIComponent(order.provider_ref || order.id)}`, {
                headers: { Authorization: `Bearer ${config.secretKey}` },
            });
            const tx = data?.data;
            if (!ok || !tx) return { state: 'pending' };
            if (tx.status === 'success') return { state: 'paid', amount: Number(tx.amount) / 100, currency: tx.currency };
            if (['failed', 'reversed'].includes(tx.status)) return { state: 'failed' };
            return { state: 'pending' };
        },

        async pawapay(order) {
            const config = await getSetting('pawapay_config');
            if (!config?.jwtToken) return { state: 'pending' };
            const baseUrl = config.baseUrl || 'https://api.pawapay.cloud';
            const { ok, data } = await fetchJson(`${baseUrl}/deposits/${encodeURIComponent(order.id)}`, {
                headers: { Authorization: `Bearer ${config.jwtToken}` },
            });
            const deposit = Array.isArray(data) ? data[0] : (data?.data || data);
            if (!ok || !deposit) return { state: 'pending' };
            if (deposit.status === 'COMPLETED') return { state: 'paid', amount: Number(deposit.amount), currency: deposit.currency };
            if (['FAILED', 'REJECTED'].includes(deposit.status)) return { state: 'failed' };
            return { state: 'pending' };
        },

        async feexpay(order) {
            const config = await getSetting('feexpay_config');
            if (!config?.token || !order.provider_ref) return { state: 'pending' };
            const { ok, data } = await fetchJson(
                `https://api.feexpay.me/api/transactions/public/single/status/${encodeURIComponent(order.provider_ref)}`,
                { headers: { Authorization: `Bearer ${config.token}` } }
            );
            const status = String(data?.status || '').toUpperCase();
            if (!ok) return { state: 'pending' };
            if (status === 'SUCCESSFUL') return { state: 'paid', amount: Number(data.amount), currency: data.currency || order.currency };
            if (['FAILED', 'CANCELED', 'CANCELLED'].includes(status)) return { state: 'failed' };
            return { state: 'pending' };
        },

        // InTouch : pas d'API de statut intégrée ici ; la confirmation vient du
        // callback authentifié par jeton (voir webhook ci-dessous).
        async intouch() {
            return { state: 'pending' };
        },

        async paydunya(order) {
            const config = await getSetting('paydunya_config');
            if (!config?.masterKey || !order.provider_ref) return { state: 'pending' };
            const { ok, data } = await fetchJson(
                `https://app.paydunya.com/api/v1/checkout-invoice/confirm/${encodeURIComponent(order.provider_ref)}`,
                {
                    headers: {
                        'PAYDUNYA-MASTER-KEY': config.masterKey,
                        'PAYDUNYA-PRIVATE-KEY': config.privateKey,
                        'PAYDUNYA-TOKEN': config.token,
                    },
                }
            );
            if (!ok || data?.response_code !== '00') return { state: 'pending' };
            if (data.status === 'completed') return { state: 'paid', amount: Number(data.invoice?.total_amount), currency: order.currency };
            if (data.status === 'cancelled') return { state: 'failed' };
            return { state: 'pending' };
        },
    };

    // ─── Notifications après émission ────────────────────────────────────
    async function notifyBuyer(order, tickets) {
        try {
            const { data: event } = await supabase
                .from('events').select('title, date, location, city, organizer_name').eq('id', order.event_id).maybeSingle();
            if (!event || order.payment_mode !== 'full') return;
            const eventDate = new Date(event.date).toLocaleString('fr-FR', { timeZone: 'Africa/Abidjan', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
            const location = [event.location, event.city].filter(Boolean).join(', ');
            const typeNames = Object.fromEntries((order.items || []).map(i => [i.ticket_type_id, i.name]));
            const buyerFirst = firstName(order.buyer_name);
            // Billets offerts par l'organisateur : ni « achat » ni « inscription ».
            const offeredBy = order.meta?.offer_kind ? `${event.organizer_name || "L'organisateur"} vous a offert` : null;
            if (order.contact_method === 'email' && order.buyer_email) {
                const ticketVars = tickets.map(ticket => ({
                    eventTitle: event.title,
                    ticketType: typeNames[ticket.ticket_type] || 'Standard',
                    eventDate,
                    location,
                    buyerName: buyerFirst,
                    holderName: ticket.guest_name || order.buyer_name || '',
                    ticketRef: ticket.id,
                    qrUrl: `${PUBLIC_API_URL}/api/public/qr?s=480&d=${encodeURIComponent(ticket.qr_code)}`,
                    jwsData: ticket.qr_code,
                }));
                // Modèle enregistré par l'admin s'il existe (un billet par e-mail), sinon un seul e-mail Babipass pour toute la commande.
                const templates = await getSetting('email_templates');
                const template = !offeredBy && Array.isArray(templates)
                    ? templates.find(t => t.id === 'ticket_purchase' && t.is_active !== false)
                    : null;
                if (template) {
                    for (const [i, vars] of ticketVars.entries()) {
                        let subject = (template.defaultSubject || template.subject || `🎟️ Votre billet pour ${event.title}`) + (tickets.length > 1 ? ` (${i + 1}/${tickets.length})` : '');
                        let html = template.defaultHtml || template.body || '';
                        for (const [key, value] of Object.entries(vars)) {
                            const safe = String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
                            html = html.split(`{{${key}}}`).join(key === 'qrUrl' ? value : safe);
                            subject = subject.split(`{{${key}}}`).join(String(value));
                        }
                        await enqueueEmail(order.buyer_email, subject, html);
                    }
                } else if (ticketVars.length) {
                    const many = tickets.length > 1;
                    await enqueueEmail(order.buyer_email, offeredBy ? `🎟️ ${offeredBy} ${many ? `${tickets.length} billets` : 'un billet'} : ${event.title}` : many ? `🎟️ Vos ${tickets.length} billets pour ${event.title}` : `🎟️ Votre billet pour ${event.title}`, ticketEmailHtml({
                        greetingName: buyerFirst,
                        intro: offeredBy
                            ? `${offeredBy} ${many ? `${tickets.length} billets` : 'un billet'} pour ${event.title}.${many ? ' Pour les donner à vos invités, ouvrez babipass.com/tickets avec cette adresse e-mail.' : ''}`
                            : `Merci pour votre ${order.provider === 'free' ? 'inscription' : 'achat'} ! Voici ${many ? `vos ${tickets.length} billets` : 'votre billet'} pour ${event.title}.`,
                        eventTitle: event.title, eventDate, location,
                        tickets: ticketVars.map(v => ({ ticketType: v.ticketType, holder: v.holderName, ticketRef: v.ticketRef, qrUrl: v.qrUrl })),
                    }));
                }
            }

            if (order.contact_method === 'wa' && order.buyer_phone) {
                const rows = tickets.map((ticket, i) => ({
                    phone: order.buyer_phone,
                    message: `${offeredBy ? `🎁 Bonjour ${buyerFirst}, ${offeredBy} un billet !` : `🎉 Merci ${buyerFirst} pour votre achat !`}\n\n🎟️ *${event.title}*${tickets.length > 1 ? ` · billet ${i + 1}/${tickets.length}` : ''}\n📅 ${eventDate}\n📍 ${location}\n🏷️ ${typeNames[ticket.ticket_type] || 'Standard'}${ticket.guest_name ? `\n👤 ${ticket.guest_name}` : ''}\nRéf. ${ticket.id}\n\nPrésentez ce QR code à l'entrée. Tous vos billets : https://babipass.com/tickets\n\n_Babipass_`,
                    media_url: `${PUBLIC_API_URL}/api/public/qr?s=480&d=${encodeURIComponent(ticket.qr_code)}`,
                    // Modèle Meta « billet_achat » : prénom, événement, date, lieu, catégorie, référence.
                    // Offert : « billet_transfert », dont la 2e valeur dit qui donne le billet (« X vous a offert »).
                    template: offeredBy ? 'billet_transfert' : 'billet_achat',
                    params: [
                        buyerFirst,
                        ...(offeredBy ? [offeredBy] : []),
                        `${event.title}${tickets.length > 1 ? ` · billet ${i + 1}/${tickets.length}` : ''}`,
                        eventDate,
                        location,
                        `${typeNames[ticket.ticket_type] || 'Standard'}${ticket.guest_name ? ` · ${ticket.guest_name}` : ''}`,
                        ticket.id,
                    ],
                }));
                const { error } = await supabase.from('whatsapp_queue').insert(rows);
                if (error) throw error;
            }
        } catch (err) {
            console.error(`[Checkout] Notification échouée pour la commande ${order.id}:`, err.message);
        }
    }

    async function loadTickets(order) {
        if (!order.ticket_ids?.length) return [];
        const { data, error } = await supabase
            .from('tickets')
            .select('id, qr_code, ticket_type, status, guest_name')
            .in('id', order.ticket_ids);
        if (error) throw error;
        return data || [];
    }

    async function finalize(order, result, source) {
        const { data, error } = await supabase.rpc('finalize_order', {
            p_order_id: order.id,
            p_provider_ref: order.provider_ref,
            p_paid_amount: result.amount,
            p_paid_currency: result.currency || order.currency,
        });
        if (error) throw error;
        console.log(`[Checkout] Commande ${order.kind || 'tickets'} ${order.id} → ${data.status} (via ${source})`);
        if (!data.already) metrics?.inc('orders_finalized_total', { kind: order.kind || 'tickets', status: data.status });
        if (data.status === 'paid' && !data.already && (order.kind || 'tickets') === 'tickets') {
            const fresh = await getOrder(order.id);
            notifyBuyer(fresh, await loadTickets(fresh));
        }
        return data.status;
    }

    /**
     * Vérifie une commande auprès de l'opérateur et la fait avancer.
     * force=true ignore l'intervalle minimal entre deux vérifications.
     */
    async function processOrder(order, { source = 'poll', force = false, trustedResult = null } = {}) {
        // Une commande expirée reste vérifiable 48 h : un client peut valider le
        // paiement sur son téléphone après le délai ; finalize_order re-réserve
        // alors les places ou marque la commande « refund_required ».
        const lateWindowMs = 48 * 60 * 60 * 1000;
        const isLateCandidate = order.status === 'expired'
            && Date.now() - new Date(order.expires_at).getTime() < lateWindowMs;
        if (order.status !== 'pending' && !isLateCandidate) {
            return order.status;
        }

        const lastChecked = order.last_checked_at ? new Date(order.last_checked_at).getTime() : 0;
        if (!force && !trustedResult && Date.now() - lastChecked < VERIFY_MIN_INTERVAL_MS) {
            return order.status;
        }
        await supabase.from('orders').update({ last_checked_at: new Date().toISOString() }).eq('id', order.id);

        let result = trustedResult;
        if (!result) {
            try {
                result = await verify[order.provider](order);
            } catch (err) {
                console.error(`[Checkout] Vérification ${order.provider} échouée pour ${order.id}:`, err.message);
                result = { state: 'pending' };
            }
        }

        if (result.state === 'paid') return finalize(order, result, source);
        if (order.status !== 'pending') return order.status;
        if (result.state === 'failed') {
            await supabase.rpc('release_order', { p_order_id: order.id, p_status: 'failed', p_reason: 'Paiement refusé par l\'opérateur' });
            return 'failed';
        }
        if (new Date(order.expires_at).getTime() < Date.now()) {
            await supabase.rpc('release_order', { p_order_id: order.id, p_status: 'expired', p_reason: 'Délai de paiement dépassé' });
            return 'expired';
        }
        return 'pending';
    }

    // ─── Routes ──────────────────────────────────────────────────────────

    /**
     * POST /api/checkout/orders
     * { event_id, items: {ticketTypeId: qty}, payment_mode, provider,
     *   buyer: {name, email?, phone?, contact_method}, buyer_location?, referral_code?,
     *   payment: {phone?, network?, countryCode?} }
     */
    /**
     * GET /api/public/payment-methods — moyens de paiement utilisables (activés
     * ET configurés). Le site n'affiche que ceux-là, pour tous les parcours.
     */
    app.get('/api/public/payment-methods', async (req, res) => {
        try {
            const { providers, paystackMobileMoney } = await availablePayments();
            res.set('Cache-Control', 'public, max-age=30, s-maxage=30');
            return res.json({ success: true, providers, paystack_mobile_money: paystackMobileMoney });
        } catch (err) {
            console.error('[Checkout] Moyens de paiement illisibles:', err.message);
            return res.status(500).json({ success: false, error: 'Indisponible.' });
        }
    });

    /** GET /api/checkout/credits/:code — solde d'un avoir, pour l'afficher avant de payer. */
    app.get('/api/checkout/credits/:code', checkoutLimiter, async (req, res) => {
        try {
            const code = String(req.params.code || '').trim().slice(0, 32);
            const { data, error } = await supabase.rpc('credit_balance', { p_code: code });
            if (error) throw error;
            if (!data) return res.status(404).json({ success: false, error: CHECKOUT_ERRORS.CREDIT_INVALID, code: 'CREDIT_INVALID' });
            return res.json({ success: true, remaining: Number(data) });
        } catch (err) {
            console.error('[Checkout] Lecture d\'avoir échouée:', err.message);
            return res.status(500).json({ success: false, error: 'Avoir illisible pour le moment.' });
        }
    });

    app.post('/api/checkout/orders', checkoutLimiter, async (req, res) => {
        try {
            const { event_id, items, payment_mode = 'full', provider, buyer = {}, buyer_location = null, referral_code = null, payment = {}, credit_code = null, business_code = null } = req.body || {};
            const creditCode = credit_code ? String(credit_code).trim().slice(0, 32) : null;
            // « credit » : tout est réglé par l'avoir, aucun opérateur.
            const creditOnly = provider === 'credit' && !!creditCode;

            if (!isUuid(event_id) || !(PROVIDERS.includes(provider) || creditOnly) || !items || typeof items !== 'object') {
                return res.status(400).json({ success: false, error: 'Commande invalide.' });
            }
            if (!creditOnly && await providerUnavailable(res, provider)) return;
            const businessCode = /^[A-Za-z0-9]{8,32}$/.test(String(business_code || '')) ? String(business_code) : null;
            const itemList = Object.entries(items)
                .map(([id, qty]) => ({ id, qty: Number(qty) }))
                .filter(i => i.qty > 0)
                // create_order accepte 50 places par ligne : achat entreprise au-delà, deux lignes (comme par virement).
                .flatMap(i => (businessCode && i.qty > 50 ? [{ ...i, qty: 50 }, { ...i, qty: i.qty - 50 }] : [i]));
            if (itemList.length === 0 || itemList.some(i => !isUuid(i.id) || !Number.isInteger(i.qty))) {
                return res.status(400).json({ success: false, error: 'Panier invalide.' });
            }

            const contactMethod = buyer.contact_method === 'wa' ? 'wa' : 'email';
            const email = contactMethod === 'email' ? String(buyer.email || '').trim().toLowerCase() : null;
            const phone = contactMethod === 'wa' ? String(buyer.phone || '').replace(/[^\d+]/g, '') : null;
            if (contactMethod === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '')) {
                return res.status(400).json({ success: false, error: 'Adresse email invalide.' });
            }
            if (contactMethod === 'wa' && !/^\+?\d{8,15}$/.test(phone || '')) {
                return res.status(400).json({ success: false, error: 'Numéro WhatsApp invalide.' });
            }

            const paymentInput = creditOnly ? {} : cleanPaymentInput(provider, payment);
            if (!paymentInput) {
                return res.status(400).json({ success: false, error: 'Numéro Mobile Money invalide.' });
            }

            if (await payerBlocked(res, paymentInput)) return;

            // Salle d'attente : au-delà du débit autorisé pour cet événement, 429 + Retry-After.
            const createAndStart = async () => {
                const { data: order, error } = await supabase.rpc('create_order', {
                    p_event_id: event_id,
                    p_items: itemList,
                    p_payment_mode: payment_mode,
                    p_provider: provider,
                    // payer_phone : numéro Mobile Money qui paie, compté dans la limite par acheteur.
                    p_buyer: { name: String(buyer.name || '').slice(0, 200) || null, email, phone, contact_method: contactMethod, payer_phone: paymentInput.phone || null,
                        // Lien Babipass Business : vérifié en base (demande validée, cet événement, une seule fois).
                        business_code: businessCode },
                    p_referral_code: referral_code ? String(referral_code).slice(0, 64) : null,
                    p_buyer_location: cleanBuyerLocation(buyer_location),
                    p_ttl_minutes: ORDER_TTL_MINUTES,
                    p_credit_code: creditCode,
                });
                if (error) {
                    const mapped = mapSqlError(error);
                    metrics?.inc('checkout_rejected_total', { code: mapped?.code || 'error' });
                    if (mapped?.code === 'PENDING_LIMIT') {
                        const contact = email || phone;
                        supabase.rpc('raise_security_alert', {
                            p_kind: 'pending_limit', p_severity: 'info',
                            p_subject: `Commandes en attente au plafond (3) pour ${contact}`,
                            p_organizer: null, p_details: { event_id, contact },
                            p_dedupe: `pending-limit:${event_id}:${contact}:${new Date().toISOString().slice(0, 13)}`,
                        }).then(({ error: e }) => e && console.warn('[Checkout] Alerte non enregistrée:', e.message));
                    }
                    if (mapped) return res.status(mapped.status).json({ success: false, error: mapped.error, code: mapped.code, retry_after: mapped.retryAfter });
                    throw error;
                }
                metrics?.inc('orders_created_total', { kind: 'tickets', provider });
                await recordCheckout(order.id, req.body?.terms_version, paymentInput, req.body?.source);

                if (creditOnly) return payWithCredit(res, order);
                // Si l'opérateur refuse, startPayment libère immédiatement les places.
                return startPayment(res, order, provider, paymentInput);
            };
            return await (admission ? admission.guard(res, event_id, createAndStart) : createAndStart());
        } catch (err) {
            console.error('[Checkout] Création de commande échouée:', err);
            return res.status(500).json({ success: false, error: 'Impossible de créer la commande.' });
        }
    });

    // ─── Événement gratuit : code WhatsApp / e-mail, puis billets ────────
    /** Contact du participant, ou { error }. Le code et la limite par personne portent sur lui. */
    function freeContact(buyer = {}) {
        if (buyer.contact_method === 'wa') {
            const phone = String(buyer.phone || '').replace(/\D/g, '');
            return /^\d{8,15}$/.test(phone) ? { method: 'wa', phone, id: phone } : { error: 'Numéro WhatsApp invalide.' };
        }
        const email = String(buyer.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'Adresse email invalide.' };
        // « moi+1@… », « moi+2@… » arrivent dans la même boîte : la limite par personne serait contournée.
        if (email.split('@')[0].includes('+')) return { error: 'Indiquez votre adresse e-mail sans le signe « + ».' };
        if (isDisposable(email)) return { error: 'Les adresses e-mail jetables ne sont pas acceptées. Utilisez votre adresse habituelle.' };
        return { method: 'email', email, id: email };
    }
    console.assert(freeContact({ contact_method: 'wa', phone: '+225 07 00 00 00 01' }).id === '2250700000001'
        && freeContact({ email: 'A@b.ci' }).id === 'a@b.ci' && freeContact({ email: 'a+1@b.ci' }).error
        && freeContact({ email: 'a@x.YOPMAIL.com' }).error && !freeContact({ email: 'a.b@gmail.com' }).error && freeContact({ contact_method: 'wa' }).error, 'freeContact');

    // Chaque code WhatsApp est facturé par Meta : 3 codes par contact en 15 minutes.
    const freeCodeLimiter = rateLimit({
        prefix: 'free-code',
        windowMs: 15 * 60 * 1000,
        max: 3,
        // Contact refusé : aucun code ne part, la route répond avec le vrai motif.
        skip: req => !!freeContact(req.body?.buyer).error,
        keyGenerator: req => freeContact(req.body?.buyer).id,
        message: { success: false, error: 'Trop de codes demandés. Réessayez dans 15 minutes.' },
        standardHeaders: true,
        legacyHeaders: false,
    });

    // Et par connexion : sans cela, un robot enverrait des codes à des milliers de numéros.
    const freeCodeIpLimiter = rateLimit({
        prefix: 'free-code-ip',
        windowMs: 15 * 60 * 1000,
        max: 100,
        message: { success: false, error: 'Trop de codes demandés depuis cette connexion. Réessayez dans 15 minutes.' },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /** POST /api/free/code { event_id, buyer: { contact_method, email?, phone? } } */
    app.post('/api/free/code', freeCodeIpLimiter, freeCodeLimiter, async (req, res) => {
        try {
            const contact = freeContact(req.body?.buyer);
            if (contact.error) return res.status(400).json({ success: false, error: contact.error });
            if (!isUuid(req.body?.event_id)) return res.status(400).json({ success: false, error: 'Événement invalide.' });
            const { data: event, error } = await supabase.from('events')
                .select('title, organizer_id, commission_rate, is_free, status').eq('id', req.body.event_id).maybeSingle();
            if (error) throw error;
            if (!event?.is_free || event.status !== 'published') {
                return res.status(400).json({ success: false, error: CHECKOUT_ERRORS.EVENT_NOT_ON_SALE });
            }
            // Pas de code (payant sur WhatsApp) si l'organisateur n'a plus de crédit.
            const [{ data: unit, error: uErr }, { data: available, error: aErr }] = await Promise.all([
                supabase.rpc('free_ticket_unit', { p_rate: event.commission_rate }),
                supabase.rpc('free_credit_available', { p_organizer_id: event.organizer_id }),
            ]);
            if (uErr || aErr) throw uErr || aErr;
            if (Number(available) < Number(unit)) {
                return res.status(409).json({ success: false, error: CHECKOUT_ERRORS.FREE_CREDIT_EXHAUSTED, code: 'FREE_CREDIT_EXHAUSTED' });
            }
            const code = await createOtp(contact.id, 'free');
            const sent = await sendOtp({ purpose: 'free', code, email: contact.email, phone: contact.phone, context: { title: event.title } });
            if (!sent) return res.status(502).json({ success: false, error: "Impossible d'envoyer le code. Réessayez." });
            return res.json({ success: true });
        } catch (err) {
            console.error('[Gratuit] Envoi du code échoué:', err.message);
            return res.status(500).json({ success: false, error: "Impossible d'envoyer le code." });
        }
    });

    /** POST /api/free/orders { event_id, items: {ticketTypeId: qty}, buyer, code, buyer_location? } */
    app.post('/api/free/orders', checkoutLimiter, async (req, res) => {
        try {
            const { event_id, items, buyer = {}, code } = req.body || {};
            const contact = freeContact(buyer);
            if (contact.error) return res.status(400).json({ success: false, error: contact.error });
            const itemList = Object.entries(items && typeof items === 'object' ? items : {})
                .map(([id, qty]) => ({ id, qty: Number(qty) })).filter(i => i.qty > 0);
            if (!isUuid(event_id) || itemList.length === 0 || itemList.some(i => !isUuid(i.id) || !Number.isInteger(i.qty))) {
                return res.status(400).json({ success: false, error: 'Commande invalide.' });
            }
            // Le code n'est consommé qu'une fois les billets émis : un refus (complet, limite) n'en demande pas un autre.
            if (!(await verifyOtp(contact.id, 'free', code))) {
                return res.status(400).json({ success: false, error: 'Code incorrect ou expiré.', code: 'BAD_CODE' });
            }
            const claim = async () => {
                const { data: order, error } = await supabase.rpc('claim_free_tickets', {
                    p_event_id: event_id,
                    p_items: itemList,
                    p_buyer: { name: String(buyer.name || '').slice(0, 200) || null, email: contact.email || null, phone: contact.phone || null, contact_method: contact.method },
                    p_buyer_location: cleanBuyerLocation(req.body?.buyer_location),
                });
                if (error) {
                    const mapped = mapSqlError(error);
                    metrics?.inc('checkout_rejected_total', { code: mapped?.code || 'error' });
                    if (mapped) return res.status(mapped.status).json({ success: false, error: mapped.error, code: mapped.code, retry_after: mapped.retryAfter });
                    throw error;
                }
                metrics?.inc('orders_created_total', { kind: 'tickets', provider: 'free' });
                await verifyOtp(contact.id, 'free', code, { consume: true });
                await recordCheckout(order.id, req.body?.terms_version, null, req.body?.source);
                notifyBuyer(order, await loadTickets(order));
                return res.status(201).json({ success: true, order: orderBody(order, 'free'), payment: { paid: true } });
            };
            return await (admission ? admission.guard(res, event_id, claim) : claim());
        } catch (err) {
            console.error('[Gratuit] Billets non émis:', err.message);
            return res.status(500).json({ success: false, error: "Impossible d'émettre les billets." });
        }
    });

    function buyerFrom(body = {}) {
        const contactMethod = body.contact_method === 'wa' ? 'wa' : 'email';
        const email = String(body.email || '').trim().toLowerCase();
        return {
            name: String(body.name || '').slice(0, 200) || null,
            email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
            phone: body.phone ? String(body.phone).replace(/[^\d+]/g, '').slice(0, 20) : null,
            contact_method: contactMethod,
        };
    }

    async function createAndPay(res, rpcName, rpcArgs, provider, payment, termsVersion = null) {
        if (!PROVIDERS.includes(provider)) return res.status(400).json({ success: false, error: 'Moyen de paiement invalide.' });
        if (await providerUnavailable(res, provider)) return;
        const paymentInput = cleanPaymentInput(provider, payment);
        if (!paymentInput) return res.status(400).json({ success: false, error: 'Numéro Mobile Money invalide.' });
        if (await payerBlocked(res, paymentInput)) return;

        const { data: order, error } = await supabase.rpc(rpcName, { ...rpcArgs, p_provider: provider });
        if (error) {
            const mapped = mapSqlError(error);
            if (mapped) return res.status(mapped.status).json({ success: false, error: mapped.error, code: mapped.code, retry_after: mapped.retryAfter });
            throw error;
        }
        await recordCheckout(order.id, termsVersion, paymentInput);
        return startPayment(res, order, provider, paymentInput);
    }

    /**
     * POST /api/checkout/donations
     * { campaign_id, amount, provider, buyer: {name, email?}, payment: {phone?, network?} }
     * La contribution n'est enregistrée qu'après vérification du paiement.
     */
    app.post('/api/checkout/donations', checkoutLimiter, async (req, res) => {
        try {
            const { campaign_id, amount, provider, buyer, payment, terms_version } = req.body || {};
            if (!isUuid(campaign_id)) return res.status(400).json({ success: false, error: 'Collecte invalide.' });
            return await createAndPay(res, 'create_donation_order', {
                p_campaign_id: campaign_id,
                p_amount: Number(amount),
                p_buyer: buyerFrom(buyer),
            }, provider, payment, terms_version);
        } catch (err) {
            console.error('[Checkout] Don échoué:', err);
            return res.status(500).json({ success: false, error: 'Impossible de créer la contribution.' });
        }
    });

    /**
     * POST /api/checkout/installments { ticket_id, provider, payment }
     * Règle la tranche suivante d'un achat en paiement fractionné. Le montant est
     * calculé par la base ; à la dernière tranche, les billets deviennent valables.
     */
    app.post('/api/checkout/installments', checkoutLimiter, async (req, res) => {
        try {
            const { ticket_id, provider, payment } = req.body || {};
            if (!ticket_id || String(ticket_id).length > 64) return res.status(400).json({ success: false, error: 'Billet invalide.' });
            return await createAndPay(res, 'create_installment_order', {
                p_ticket_id: String(ticket_id),
                p_buyer: {},
            }, provider, payment);
        } catch (err) {
            console.error('[Checkout] Tranche échouée:', err);
            return res.status(500).json({ success: false, error: 'Impossible de créer le paiement de la tranche.' });
        }
    });

    // ─── Billets physiques (organisateur connecté) ───────────────────────

    function physicalArgs(user, body = {}) {
        return {
            p_organizer_id: user.id,
            p_event_id: body.event_id,
            p_category_id: String(body.category_id || '').slice(0, 64),
            p_quantity: Number(body.quantity),
        };
    }

    async function requireOrganizer(req, res) {
        const user = await getAuthenticatedUser(req);
        if (!user) {
            res.status(401).json({ success: false, error: 'Authentification requise.' });
            return null;
        }
        if (!isUuid(req.body?.event_id)) {
            res.status(400).json({ success: false, error: 'Événement invalide.' });
            return null;
        }
        return user;
    }

    /**
     * POST /api/organizer/offers { event_id, ticket_type_id, kind, people: [{ name, email|phone, qty }], request_id }
     * Billets offerts par l'organisateur : commission prélevée en base (offer_tickets), puis un envoi par contact.
     */
    app.post('/api/organizer/offers', checkoutLimiter, async (req, res) => {
        try {
            const user = await requireOrganizer(req, res);
            if (!user) return;
            const { event_id, ticket_type_id, kind, request_id } = req.body;
            const people = (Array.isArray(req.body.people) ? req.body.people : []).slice(0, 101).map(p => {
                const email = String(p?.email || '').trim().toLowerCase();
                const phone = String(p?.phone || '').replace(/\D/g, '');
                return { name: String(p?.name || '').trim().slice(0, 200), qty: Number(p?.qty), ...(email ? { email } : { phone }) };
            });
            const invalid = people.find(p => !p.name || !Number.isInteger(p.qty) || p.qty < 1
                || (p.email ? !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email) : !/^\d{8,15}$/.test(p.phone)));
            if (!isUuid(ticket_type_id) || !isUuid(request_id) || !people.length || people.length > 100) {
                return res.status(400).json({ success: false, error: 'Indiquez une catégorie et de 1 à 100 personnes.' });
            }
            if (invalid) return res.status(400).json({ success: false, error: `À corriger : ${invalid.name || invalid.email || invalid.phone || 'une ligne sans nom'}.` });
            // Un message WhatsApp facturé par billet : au-delà de 10, un seul e-mail.
            if (people.some(p => p.phone && p.qty > 10)) return res.status(400).json({ success: false, error: 'Au-delà de 10 billets pour un même contact, indiquez un e-mail.' });
            const { data, error } = await supabase.rpc('offer_tickets', {
                p_organizer_id: user.id, p_event_id: event_id, p_ticket_type: ticket_type_id, p_kind: String(kind || ''), p_people: people, p_request_id: request_id,
            });
            if (error) {
                const mapped = mapSqlError(error);
                if (mapped) return res.status(mapped.status).json({ success: false, error: mapped.error, code: mapped.code });
                throw error;
            }
            res.json({ success: true, tickets: data.tickets, commission: data.commission });
            // Déjà traité (renvoi après coupure) : les messages sont partis la première fois.
            if (data.already) return;
            for (const id of data.orders) {
                try {
                    const order = await getOrder(id);
                    await notifyBuyer(order, await loadTickets(order));
                } catch (sendErr) {
                    console.error(`[Offre] Envoi échoué pour la commande ${id}:`, sendErr.message);
                }
            }
        } catch (err) {
            console.error('[Offre] Billets non émis:', err.message);
            return res.status(500).json({ success: false, error: "Impossible d'offrir ces billets. Réessayez." });
        }
    });

    /** POST /api/physical/quote { event_id, category_id, quantity } — commission calculée en base */
    app.post('/api/physical/quote', async (req, res) => {
        try {
            const user = await requireOrganizer(req, res);
            if (!user) return;
            const { data, error } = await supabase.rpc('physical_batch_quote', physicalArgs(user, req.body));
            if (error) {
                const mapped = mapSqlError(error);
                if (mapped) return res.status(mapped.status).json({ success: false, error: mapped.error, code: mapped.code, retry_after: mapped.retryAfter });
                throw error;
            }
            return res.json({ success: true, quote: data });
        } catch (err) {
            console.error('[Physical] Devis échoué:', err);
            return res.status(500).json({ success: false, error: 'Impossible de calculer la commission.' });
        }
    });

    /**
     * POST /api/physical/batches { event_id, category_id, quantity }
     * Génère le lot si la commission est réglée (gratuit, jeton pré-payé ou wallet).
     * Sinon : { status: 'payment_required', quote } → payer via /api/physical/commission-orders.
     */
    app.post('/api/physical/batches', checkoutLimiter, async (req, res) => {
        try {
            const user = await requireOrganizer(req, res);
            if (!user) return;
            const { data, error } = await supabase.rpc('create_physical_batch', physicalArgs(user, req.body));
            if (error) {
                const mapped = mapSqlError(error);
                if (mapped) return res.status(mapped.status).json({ success: false, error: mapped.error, code: mapped.code, retry_after: mapped.retryAfter });
                throw error;
            }
            return res.json({ success: true, ...data });
        } catch (err) {
            console.error('[Physical] Lot échoué:', err);
            return res.status(500).json({ success: false, error: 'Impossible de générer les billets.' });
        }
    });

    /** POST /api/physical/commission-orders { event_id, category_id, quantity, provider, payment } */
    /**
     * POST /api/pos-credit/orders { amount, provider, payment } — organisateur connecté.
     * Recharge du crédit guichet : il couvre la commission Babipass des ventes en espèces de ses agents.
     */
    app.post('/api/pos-credit/orders', checkoutLimiter, async (req, res) => {
        try {
            const user = await getAuthenticatedUser(req);
            if (!user) return res.status(401).json({ success: false, error: 'Authentification requise.' });
            return await createAndPay(res, 'create_pos_credit_order', {
                p_organizer_id: user.id,
                p_amount: Number(req.body?.amount),
                p_buyer: { name: user.user_metadata?.name || null, email: user.email || null, contact_method: 'email' },
            }, req.body?.provider, req.body?.payment);
        } catch (err) {
            console.error('[Guichet] Recharge du crédit échouée:', err);
            return res.status(500).json({ success: false, error: 'Impossible de lancer la recharge.' });
        }
    });

    app.post('/api/physical/commission-orders', checkoutLimiter, async (req, res) => {
        try {
            const user = await requireOrganizer(req, res);
            if (!user) return;
            return await createAndPay(res, 'create_physical_commission_order', {
                ...physicalArgs(user, req.body),
                p_buyer: { name: user.user_metadata?.name || null, email: user.email || null, contact_method: 'email' },
            }, req.body.provider, req.body.payment);
        } catch (err) {
            console.error('[Physical] Commande de commission échouée:', err);
            return res.status(500).json({ success: false, error: 'Impossible de lancer le paiement de la commission.' });
        }
    });

    /**
     * GET /api/checkout/orders/:id?token=…
     * Statut de la commande ; déclenche une vérification auprès de l'opérateur si
     * elle est en attente. Les billets ne sont renvoyés qu'une fois payée.
     */
    app.get('/api/checkout/orders/:id', async (req, res) => {
        try {
            if (!isUuid(req.params.id)) return res.status(404).json({ success: false, error: 'Commande introuvable.' });
            let order = await getOrder(req.params.id);
            if (!order || !safeEqual(order.public_token, req.query.token)) {
                return res.status(404).json({ success: false, error: 'Commande introuvable.' });
            }

            if (order.status === 'pending' || order.status === 'expired') {
                await processOrder(order, { source: 'poll' });
                order = await getOrder(order.id);
            }

            const kind = order.kind || 'tickets';
            const body = {
                success: true,
                status: order.status,
                kind,
                amount_due: Number(order.amount_due),
                payment_mode: order.payment_mode,
                expires_at: order.expires_at,
                // Pour la page de retour du paiement (/paiement-termine).
                event_id: order.event_id || null,
                campaign_id: order.campaign_id || null,
                total_amount: Number(order.total_amount),
            };
            if (order.status === 'paid' && kind === 'tickets') {
                body.tickets = await loadTickets(order);
                body.installment = order.meta?.installment || null;
            }
            if (order.status === 'paid' && kind === 'installment' && order.parent_order_id) {
                // Billets de l'achat d'origine : « valid » dès que la totalité est réglée.
                const parent = await getOrder(order.parent_order_id);
                body.tickets = await loadTickets(parent);
                body.fully_paid = Number(parent.amount_paid) >= Number(parent.total_amount);
                body.amount_paid = Number(parent.amount_paid);
                body.total_amount = Number(parent.total_amount);
                body.installments_total = Number(parent.meta?.installment?.count) || 3;
            }
            return res.json(body);
        } catch (err) {
            console.error('[Checkout] Lecture de commande échouée:', err);
            return res.status(500).json({ success: false, error: 'Erreur de vérification du paiement.' });
        }
    });

    const businessLimiter = rateLimit({
        prefix: 'business',
        windowMs: 60 * 60 * 1000,
        max: 5,
        message: { success: false, error: 'Trop de demandes. Réessayez dans une heure.' },
        standardHeaders: true,
        legacyHeaders: false,
    });
    const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    /**
     * POST /api/business/requests — Babipass Business : demande d'achat groupé d'une entreprise.
     * Enregistrée pour l'admin (onglet Babipass Business) ; support@babipass.com est prévenu.
     */
    app.post('/api/business/requests', businessLimiter, async (req, res) => {
        try {
            const b = req.body || {};
            const text = (v, max) => String(v || '').trim().slice(0, max);
            const row = {
                company_name: text(b.company_name, 200), ncc: text(b.ncc, 40) || null,
                contact_name: text(b.contact_name, 200), email: text(b.email, 320).toLowerCase(),
                phone: text(b.phone, 32).replace(/[^\d+ ]/g, '') || null, event_id: b.event_id,
                category: text(b.category, 100) || null, quantity: Number(b.quantity), message: text(b.message, 2000) || null,
            };
            if (row.company_name.length < 2 || row.contact_name.length < 2) return res.status(400).json({ success: false, error: "Indiquez l'entreprise et le nom du contact." });
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) return res.status(400).json({ success: false, error: 'Adresse e-mail invalide.' });
            if (!Number.isInteger(row.quantity) || row.quantity < 1 || row.quantity > 1000) return res.status(400).json({ success: false, error: 'Nombre de billets entre 1 et 1000.' });
            if (!isUuid(row.event_id)) return res.status(400).json({ success: false, error: 'Choisissez un événement.' });
            const { data: event } = await supabase.from('events').select('id, title, status, date, is_free').eq('id', row.event_id).maybeSingle();
            if (!event || event.status !== 'published' || (event.date && new Date(event.date) < new Date())) {
                return res.status(400).json({ success: false, error: "Cet événement n'est pas en vente." });
            }
            row.payment = !event.is_free && ['online', 'transfer'].includes(b.payment) ? b.payment : null;
            const { error } = await supabase.from('business_requests').insert(row);
            if (error) throw error;
            enqueueEmail('support@babipass.com', `Babipass Business : demande de ${row.company_name} (${row.quantity} billets)`,
                `<p><b>${esc(row.company_name)}</b> (NCC ${esc(row.ncc || '-')}) demande <b>${row.quantity} billets</b> pour <b>${esc(event.title)}</b>.</p>` +
                `<p>Contact : ${esc(row.contact_name)}, ${esc(row.email)}, ${esc(row.phone || '-')}<br>Catégorie : ${esc(row.category || '-')}<br>Paiement souhaité : ${{ online: 'Mobile Money ou carte', transfer: 'virement bancaire' }[row.payment] || '-'}</p>` +
                `<p>${esc(row.message || '')}</p><p>À traiter dans l'admin, onglet « Babipass Business ».</p>`)
                .catch(e => console.warn('[Business] E-mail support non envoyé:', e.message));
            return res.json({ success: true });
        } catch (err) {
            console.error('[Business] Demande non enregistrée:', err.message);
            return res.status(500).json({ success: false, error: 'Demande non enregistrée. Réessayez ou écrivez à support@babipass.com.' });
        }
    });

    /**
     * POST /api/admin/business/transfer-received  { request_id, reference }
     * L'admin a vu le virement sur le relevé bancaire : la commande est payée et les billets partent.
     */
    app.post('/api/admin/business/transfer-received', async (req, res) => {
        try {
            const user = await getAuthenticatedUser(req);
            if (!user) return res.status(401).json({ success: false, error: 'Authentification requise.' });
            if (!(await isAdminRequest(req, user))) return res.status(403).json({ success: false, error: 'Réservé aux administrateurs.' });
            if (!isUuid(req.body?.request_id)) return res.status(400).json({ success: false, error: 'Demande invalide.' });
            const { data, error } = await supabase.rpc('confirm_business_transfer', {
                p_admin: user.id, p_request_id: req.body.request_id, p_bank_reference: String(req.body.reference || ''),
            });
            if (error) throw error;
            if (!data.ok) return res.status(409).json({ success: false, error: data.error });
            notifyOrder(data.order_id).catch(err => console.error('[Business] Envoi des billets échoué:', err.message));
            return res.json({ success: true });
        } catch (err) {
            console.error('[Business] Virement non confirmé:', err.message);
            return res.status(500).json({ success: false, error: 'Virement non confirmé. Rechargez la page avant de réessayer.' });
        }
    });

    /**
     * POST /api/checkout/orders/:id/cancel  { token }
     * L'acheteur a fermé la fenêtre Paystack sans payer : places libérées tout de suite
     * (au lieu de 15 min). Paystack est interrogé d'abord : payé → billets ; en cours → on attend.
     * La commande passe « expired » (pas « failed ») : un paiement confirmé plus tard reste traité (48 h).
     */
    app.post('/api/checkout/orders/:id/cancel', checkoutLimiter, async (req, res) => {
        try {
            if (!isUuid(req.params.id)) return res.status(404).json({ success: false, error: 'Commande introuvable.' });
            const order = await getOrder(req.params.id);
            if (!order || !safeEqual(order.public_token, req.body?.token)) {
                return res.status(404).json({ success: false, error: 'Commande introuvable.' });
            }
            // Achats de billets seulement (dons, tranches, commissions : expiration normale).
            if (order.status !== 'pending' || order.provider !== 'paystack' || (order.kind || 'tickets') !== 'tickets') {
                return res.json({ success: true, status: order.status });
            }

            const config = await getSetting('paystack_config');
            if (!config?.secretKey) return res.json({ success: true, status: 'pending' });
            const { ok, status: httpStatus, data } = await fetchJson(`https://api.paystack.co/transaction/verify/${encodeURIComponent(order.provider_ref || order.id)}`, {
                headers: { Authorization: `Bearer ${config.secretKey}` },
            });
            const txStatus = data?.data?.status;
            if (txStatus === 'success') {
                return res.json({ success: true, status: await processOrder(order, { source: 'cancel-check', force: true }) });
            }
            // Transaction jamais lancée (404), abandonnée ou refusée : on libère. Sinon (validation en cours sur le téléphone…) on attend.
            const released = (!ok && httpStatus === 404) || ['abandoned', 'failed'].includes(txStatus);
            if (!released) return res.json({ success: true, status: 'pending' });
            const { error } = await supabase.rpc('release_order', { p_order_id: order.id, p_status: 'expired', p_reason: 'Fenêtre de paiement fermée sans payer' });
            if (error) throw error;
            return res.json({ success: true, status: 'expired' });
        } catch (err) {
            console.error('[Checkout] Annulation de commande échouée:', err.message);
            // Sans annulation, la commande expire seule au bout de 15 min : rien de bloquant pour l'acheteur.
            return res.json({ success: true, status: 'pending' });
        }
    });

    /**
     * POST /api/checkout/orders/:id/commune  { token, commune_id }
     * Commune indiquée après le paiement (page « paiement réussi ») : sert à la carte des acheteurs.
     */
    app.post('/api/checkout/orders/:id/commune', checkoutLimiter, async (req, res) => {
        try {
            const communeId = req.body?.commune_id;
            if (!isUuid(req.params.id) || !Number.isInteger(communeId) || communeId <= 0 || communeId >= 32768) {
                return res.status(400).json({ success: false, error: 'Commune invalide.' });
            }
            const order = await getOrder(req.params.id);
            if (!order || !safeEqual(order.public_token, req.body?.token)) {
                return res.status(404).json({ success: false, error: 'Commande introuvable.' });
            }
            const { error } = await supabase.rpc('set_order_commune', { p_order_id: order.id, p_commune_id: communeId });
            if (error) {
                if (String(error.message).includes('COMMUNE_UNKNOWN')) return res.status(400).json({ success: false, error: 'Commune invalide.' });
                throw error;
            }
            return res.json({ success: true });
        } catch (err) {
            console.error('[Checkout] Commune non enregistrée:', err.message);
            return res.status(500).json({ success: false, error: 'Commune non enregistrée.' });
        }
    });

    /**
     * POST /api/webhooks/payments/:provider/:orderId?t=…
     * Callback opérateur (FeexPay, InTouch, PayDunya). L'URL contient un jeton
     * HMAC propre à la commande ; on revérifie ensuite auprès de l'opérateur.
     */
    app.post('/api/webhooks/payments/:provider/:orderId', async (req, res) => {
        try {
            const { provider, orderId } = req.params;
            if (!PROVIDERS.includes(provider) || !isUuid(orderId) || !safeEqual(req.query.t, callbackToken(orderId))) {
                return res.status(401).json({ success: false });
            }
            const order = await getOrder(orderId);
            if (!order || order.provider !== provider) return res.status(404).json({ success: false });

            let trustedResult = null;
            if (provider === 'intouch') {
                // Pas d'API de statut : on s'appuie sur le callback authentifié par jeton,
                // en contrôlant que le montant correspond.
                const status = String(req.body?.status || '').toUpperCase();
                if (status === 'SUCCESSFUL' || status === 'SUCCESS') {
                    trustedResult = { state: 'paid', amount: Number(req.body?.amount ?? order.amount_due), currency: order.currency };
                } else if (['FAILED', 'FAILURE', 'CANCELLED'].includes(status)) {
                    trustedResult = { state: 'failed' };
                }
            }

            const status = await processOrder(order, { source: `webhook:${provider}`, force: true, trustedResult });
            return res.json({ success: true, status });
        } catch (err) {
            console.error('[Checkout] Webhook paiement échoué:', err);
            return res.status(500).json({ success: false });
        }
    });

    /**
     * POST /api/webhooks/paystack — signature x-paystack-signature (HMAC-SHA512).
     */
    app.post('/api/webhooks/paystack', async (req, res) => {
        try {
            const config = await getSetting('paystack_config');
            const signature = req.headers['x-paystack-signature'];
            if (!config?.secretKey || !req.rawBody || !signature) return res.status(401).end();
            const expected = crypto.createHmac('sha512', config.secretKey).update(req.rawBody).digest('hex');
            if (!safeEqual(signature, expected)) return res.status(401).end();

            const reference = req.body?.data?.reference;
            if (req.body?.event === 'charge.success' && isUuid(reference)) {
                const order = await getOrder(reference);
                if (order && order.provider === 'paystack') {
                    await processOrder(order, { source: 'webhook:paystack', force: true });
                }
            }
            return res.status(200).end();
        } catch (err) {
            console.error('[Checkout] Webhook Paystack échoué:', err);
            return res.status(500).end();
        }
    });

    /**
     * POST /api/webhooks/jeko — signature Jeko-Signature (HMAC-SHA256 du corps brut, hex).
     * Jeko n'envoie rien pour un échec : la réconciliation et le suivi du navigateur s'en chargent.
     */
    app.post('/api/webhooks/jeko', async (req, res) => {
        try {
            const config = await getSetting('jeko_config');
            const signature = req.headers['jeko-signature'];
            if (!config?.webhookSecret || !req.rawBody || !signature) return res.status(401).end();
            const expected = crypto.createHmac('sha256', config.webhookSecret).update(req.rawBody).digest('hex');
            if (!safeEqual(String(signature).toLowerCase(), expected)) return res.status(401).end();

            if (req.headers['jeko-event'] === 'TRANSACTION_COMPLETED' && req.body?.transactionType === 'transfer') {
                // Envoi d'argent (payout) : traité par services/payouts.js.
                if (onJekoTransfer) await onJekoTransfer(req.body?.transactionDetails || {});
            } else if (req.headers['jeko-event'] === 'TRANSACTION_COMPLETED') {
                const details = req.body?.transactionDetails || {};
                let order = isUuid(details.reference) ? await getOrder(details.reference) : null;
                if (!order && details.id) {
                    const { data } = await supabase.from('orders').select('*').eq('provider_ref', String(details.id)).maybeSingle();
                    order = data;
                }
                // Le webhook ne fait que déclencher la vérification auprès de l'API Jeko.
                if (order && order.provider === 'jeko') await processOrder(order, { source: 'webhook:jeko', force: true });
            }
            return res.status(200).end();
        } catch (err) {
            console.error('[Checkout] Webhook Jeko échoué:', err);
            return res.status(500).end();
        }
    });

    // ─── Réconciliation périodique ───────────────────────────────────────
    // Vérifie les commandes en attente (au cas où un webhook serait perdu) et
    // libère celles dont le délai est dépassé. Sûr en multi-instances : les
    // fonctions SQL verrouillent la commande (FOR UPDATE).
    async function reconcile() {
        try {
            const staleBefore = new Date(Date.now() - 30 * 1000).toISOString();
            const { data: pending, error } = await supabase
                .from('orders')
                .select('*')
                .eq('status', 'pending')
                // Virements : rien à vérifier avant l'échéance (7 jours), sinon ils occuperaient les 50 places.
                .or(`provider.neq.virement,expires_at.lt.${new Date().toISOString()}`)
                .or(`last_checked_at.is.null,last_checked_at.lt.${staleBefore}`)
                .order('created_at', { ascending: true })
                .limit(50);
            if (error) {
                if (error.code !== '42P01') console.error('[Checkout] Réconciliation:', error.message);
                return;
            }
            for (const order of pending || []) {
                await processOrder(order, { source: 'reconcile', force: true });
            }

            // Paiements tardifs : commandes expirées depuis moins de 2 h, revérifiées toutes les 2 min.
            const lateSince = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
            const lateCheckedBefore = new Date(Date.now() - 2 * 60 * 1000).toISOString();
            const { data: expired } = await supabase
                .from('orders')
                .select('*')
                .eq('status', 'expired')
                .gt('expires_at', lateSince)
                .or(`last_checked_at.is.null,last_checked_at.lt.${lateCheckedBefore}`)
                .limit(50);
            for (const order of expired || []) {
                await processOrder(order, { source: 'reconcile-late', force: true });
            }
        } catch (err) {
            console.error('[Checkout] Réconciliation échouée:', err.message);
        }
    }

    /** Billets d'une commande déjà payée envoyés à l'acheteur (vente au guichet). */
    async function notifyOrder(orderId) {
        const order = await getOrder(orderId);
        if (order?.status === 'paid') await notifyBuyer(order, await loadTickets(order));
    }

    return { reconcile, notifyOrder, mapSqlError };
}

module.exports = { registerCheckoutRoutes };
