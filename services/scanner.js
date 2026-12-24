// ═══════════════════════════════════════════════════════════════════════════
// ─── AGENTS & SCANNER (contrôle d'accès) ──────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
// Les agents n'ont pas de compte Supabase : après vérification du code et du
// PIN (agent_authenticate, verrouillage après 5 échecs), le serveur délivre un
// jeton signé (HMAC-SHA256) valable 12 h. Chaque scan passe par le serveur et
// la fonction SQL scanner_check_in, qui limite l'agent à ses événements et
// valide le billet de façon atomique (pas de double entrée).
// ═══════════════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const { ticketEmailHtml, firstName } = require('./ticketEmail');

const AGENT_TOKEN_TTL_S = 12 * 60 * 60;
const MAX_SYNC_BATCH = 500;
const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function registerScannerRoutes(app, { supabase, enqueueEmail, rateLimit, checkout, readWalletToken, verifyOtp, normalizeIdentifier, getAuthenticatedUser }) {
    const TOKEN_SECRET = process.env.AGENT_TOKEN_SECRET
        || crypto.createHash('sha256').update(`agent-token:${process.env.SUPABASE_SERVICE_ROLE_KEY}`).digest('hex');

    const agentLoginLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 20,
        message: { success: false, error: 'Trop de tentatives de connexion. Réessayez dans 15 minutes.' },
        standardHeaders: true,
        legacyHeaders: false,
    });
    const transferLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 10,
        message: { success: false, error: 'Trop de transferts. Réessayez plus tard.' },
        standardHeaders: true,
        legacyHeaders: false,
    });

    // Guichet : un agent peut enchaîner les ventes (file d'attente à l'entrée).
    const posSaleLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        message: { success: false, error: 'Trop de ventes en peu de temps. Patientez un instant.' },
        standardHeaders: true,
        legacyHeaders: false,
    });

    // ─── Jeton agent ─────────────────────────────────────────────────────
    const b64url = buf => Buffer.from(buf).toString('base64url');
    const sign = data => crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');

    function issueAgentToken(agent) {
        const payload = b64url(JSON.stringify({
            sub: agent.id,
            code: agent.agent_code,
            ev: agent.event_id || null,
            org: agent.organizer_id || null,
            typ: agent.agent_type || null,
            exp: Math.floor(Date.now() / 1000) + AGENT_TOKEN_TTL_S,
        }));
        return `${payload}.${sign(payload)}`;
    }

    function verifyAgentToken(token) {
        const [payload, signature] = String(token || '').split('.');
        if (!payload || !signature) return null;
        const expected = Buffer.from(sign(payload));
        const actual = Buffer.from(signature);
        if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
        try {
            const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
            if (!claims.sub || !claims.exp || claims.exp < Date.now() / 1000) return null;
            return claims;
        } catch {
            return null;
        }
    }

    function requireAgent(req, res, next) {
        const header = req.headers.authorization || '';
        const claims = header.startsWith('Agent ') ? verifyAgentToken(header.slice(6)) : null;
        if (!claims) return res.status(401).json({ success: false, error: 'Session agent expirée. Reconnectez-vous.' });
        req.agent = claims;
        return next();
    }

    // ─── Routes agent ────────────────────────────────────────────────────

    /** POST /api/agent/login { agent_code, pin } */
    app.post('/api/agent/login', agentLoginLimiter, async (req, res) => {
        try {
            const code = String(req.body?.agent_code || '').trim();
            const pin = String(req.body?.pin || '');
            if (!code || !pin || code.length > 64 || pin.length > 32) {
                return res.status(400).json({ success: false, error: 'Identifiant Agent ou Code PIN invalide.' });
            }
            const { data, error } = await supabase.rpc('agent_authenticate', { p_agent_code: code, p_pin: pin });
            if (error) throw error;
            if (!data?.success) return res.status(401).json({ success: false, error: data?.error || 'Identifiant Agent ou Code PIN invalide.' });

            const token = issueAgentToken(data.agent);
            return res.json({
                success: true,
                agent: data.agent,
                token,
                expires_at: Date.now() + AGENT_TOKEN_TTL_S * 1000,
            });
        } catch (err) {
            console.error('[Agent login] Error:', err);
            return res.status(500).json({ success: false, error: 'Erreur serveur lors de la connexion.' });
        }
    });

    // ─── Guichet : vente en espèces (agent POS) ──────────────────────────

    function requirePos(req, res, next) {
        if (req.agent?.typ !== 'POS') return res.status(403).json({ success: false, error: "Ce compte agent n'est pas autorisé à vendre au guichet." });
        return next();
    }

    function sendSqlError(res, error, fallback) {
        const mapped = checkout?.mapSqlError(error);
        if (mapped) return res.status(mapped.status).json({ success: false, error: mapped.error, code: mapped.code });
        console.error('[Guichet]', fallback, error);
        return res.status(500).json({ success: false, error: fallback });
    }

    /** GET /api/agent/pos — événements que l'agent peut vendre, catégories, cash détenu. */
    app.get('/api/agent/pos', requireAgent, requirePos, async (req, res) => {
        const { data, error } = await supabase.rpc('agent_pos_context', { p_agent_id: req.agent.sub });
        if (error) return sendSqlError(res, error, 'Guichet indisponible pour le moment.');
        res.set('Cache-Control', 'no-store');
        return res.json({ success: true, ...data });
    });

    /**
     * POST /api/agent/sales { event_id, items: {ticketTypeId: qty}, buyer: { name?, phone } }
     * Vente en espèces : la base vérifie l'agent, l'événement, le stock et couvre la commission
     * Babipass (solde en ligne ou crédit guichet de l'organisateur) avant d'émettre les billets.
     */
    app.post('/api/agent/sales', posSaleLimiter, requireAgent, requirePos, async (req, res) => {
        const { event_id, items, buyer = {} } = req.body || {};
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const itemList = Object.entries(items && typeof items === 'object' ? items : {})
            .map(([id, qty]) => ({ id, qty: Number(qty) })).filter(i => i.qty > 0);
        const phone = String(buyer.phone || '').replace(/[^\d]/g, '');
        if (!uuid.test(String(event_id || '')) || !itemList.length || itemList.some(i => !uuid.test(i.id) || !Number.isInteger(i.qty) || i.qty > 50)) {
            return res.status(400).json({ success: false, error: 'Vente invalide.' });
        }
        if (!/^\d{8,15}$/.test(phone)) {
            return res.status(400).json({ success: false, error: "Numéro WhatsApp de l'acheteur invalide (indicatif compris)." });
        }
        const { data, error } = await supabase.rpc('agent_cash_sale', {
            p_agent_id: req.agent.sub,
            p_event_id: event_id,
            p_items: itemList,
            p_buyer: { name: String(buyer.name || '').slice(0, 200) || null, phone, contact_method: 'wa' },
        });
        if (error) return sendSqlError(res, error, "La vente n'a pas pu être enregistrée.");
        // Billets envoyés par WhatsApp ; un échec d'envoi n'annule pas la vente (billets visibles via « Retrouver mes billets »).
        checkout?.notifyOrder(data.order_id).catch(err => console.error('[Guichet] Envoi des billets échoué:', err.message));
        return res.status(201).json({ success: true, sale: data });
    });

    /** POST /api/agent/sales/:orderId/cancel — l'agent annule sa vente (30 minutes, cash encore en main). */
    app.post('/api/agent/sales/:orderId/cancel', posSaleLimiter, requireAgent, requirePos, async (req, res) => {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.orderId)) {
            return res.status(400).json({ success: false, error: 'Vente invalide.' });
        }
        const { data, error } = await supabase.rpc('agent_cancel_cash_sale', { p_agent_id: req.agent.sub, p_order_id: req.params.orderId });
        if (error) return sendSqlError(res, error, "La vente n'a pas pu être annulée.");
        return res.json({ success: true, cancellation: data });
    });

    /** POST /api/scanner/scan { code } — code = identifiant du billet ou contenu du QR */
    app.post('/api/scanner/scan', requireAgent, async (req, res) => {
        try {
            const code = String(req.body?.code || '').trim();
            if (!code) return res.status(400).json({ success: false, error: 'Code manquant.' });
            const { data, error } = await supabase.rpc('scanner_check_in', { p_agent_id: req.agent.sub, p_code: code });
            if (error) throw error;
            if (data?.result === 'agent_disabled') {
                return res.status(401).json({ success: false, error: 'Compte agent désactivé.' });
            }
            return res.json({ success: true, ...data });
        } catch (err) {
            console.error('[Scanner] Scan échoué:', err);
            return res.status(500).json({ success: false, error: 'Erreur lors de la validation.' });
        }
    });

    /** GET /api/scanner/snapshot — statuts des billets de l'agent, pour le mode hors-ligne */
    app.get('/api/scanner/snapshot', requireAgent, async (req, res) => {
        try {
            const { data, error } = await supabase.rpc('scanner_ticket_snapshot', { p_agent_id: req.agent.sub });
            if (error) throw error;
            return res.json({ success: true, tickets: data || [] });
        } catch (err) {
            console.error('[Scanner] Snapshot échoué:', err);
            return res.status(500).json({ success: false, error: 'Impossible de charger les billets.' });
        }
    });

    /**
     * POST /api/scanner/sync { codes: [...] } — scans faits hors-ligne.
     * Chaque code est validé comme un scan normal ; « already_used » signale un
     * billet déjà entré par un autre point de contrôle pendant la coupure.
     */
    app.post('/api/scanner/sync', requireAgent, async (req, res) => {
        try {
            const codes = Array.isArray(req.body?.codes) ? req.body.codes.slice(0, MAX_SYNC_BATCH) : [];
            const results = [];
            for (const raw of codes) {
                const code = String(raw || '').trim();
                if (!code) continue;
                const { data, error } = await supabase.rpc('scanner_check_in', { p_agent_id: req.agent.sub, p_code: code });
                results.push({ code, result: error ? 'error' : data?.result });
                if (data?.result === 'agent_disabled') break;
            }
            return res.json({ success: true, results });
        } catch (err) {
            console.error('[Scanner] Synchronisation échouée:', err);
            return res.status(500).json({ success: false, error: 'Synchronisation impossible.' });
        }
    });

    // ─── Transfert de billet ─────────────────────────────────────────────

    /** Textes de l'événement et du QR pour annoncer un billet transféré. */
    async function transferredTicketInfo(eventId, ticketType) {
        const typeId = /^[0-9a-f-]{36}$/i.test(ticketType || '') ? ticketType : null;
        const [{ data: event }, { data: type }] = await Promise.all([
            supabase.from('events').select('title, date, location, city').eq('id', eventId).maybeSingle(),
            typeId ? supabase.from('ticket_types').select('name').eq('id', typeId).maybeSingle() : Promise.resolve({ data: null }),
        ]);
        return {
            eventTitle: event?.title || 'votre événement',
            eventDate: event?.date ? new Date(event.date).toLocaleString('fr-FR', { timeZone: 'Africa/Abidjan', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '',
            location: [event?.location, event?.city].filter(Boolean).join(', '),
            ticketType: type?.name || (typeId ? 'Standard' : ticketType) || 'Standard',
        };
    }
    const ticketQrUrl = id => `${(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/public/qr?s=480&d=${encodeURIComponent(id)}`;
    const sendTransferredTicketEmail = (from, info, { id, name, email }) =>
        enqueueEmail(email, `🎟️ ${from} un billet : ${info.eventTitle}`, ticketEmailHtml({
            greetingName: firstName(name),
            intro: `${from} un billet à votre nom pour ${info.eventTitle}.`,
            eventTitle: info.eventTitle, eventDate: info.eventDate, location: info.location,
            tickets: [{ ticketType: info.ticketType, holder: name, ticketRef: id, qrUrl: ticketQrUrl(id) }],
        }));

    /**
     * POST /api/business/distribute { request_id, people: [{ name, email }] } (compte entreprise connecté)
     * Donne un billet à chaque personne, tout ou rien (business_distribute), puis envoie les e-mails.
     */
    app.post('/api/business/distribute', transferLimiter, async (req, res) => {
        try {
            const user = await getAuthenticatedUser(req);
            if (!user) return res.status(401).json({ success: false, error: 'Reconnectez-vous à votre espace.' });
            if (!/^[0-9a-f-]{36}$/i.test(req.body?.request_id || '')) return res.status(400).json({ success: false, error: 'Demande invalide.' });
            const { data, error } = await supabase.rpc('business_distribute', { p_user: user.id, p_request_id: req.body.request_id, p_people: req.body.people ?? null });
            if (error) throw error;
            if (!data.ok) return res.status(400).json({ success: false, error: data.error });

            // Les billets sont déjà à leur nom : un e-mail en échec est signalé, le billet reste visible dans « Mes billets ».
            const failed = [];
            const infos = new Map();
            for (const t of data.sent) {
                try {
                    if (!infos.has(t.ticket_type)) infos.set(t.ticket_type, await transferredTicketInfo(data.event_id, t.ticket_type));
                    await sendTransferredTicketEmail(`${data.company} vous a transféré`, infos.get(t.ticket_type), t);
                } catch (mailErr) {
                    console.error('[Business] E-mail de billet non envoyé:', mailErr.message);
                    failed.push(t.name);
                }
            }
            return res.json({ success: true, sent: data.sent.length, skipped: data.skipped, failed });
        } catch (err) {
            console.error('[Business] Distribution échouée:', err.message);
            return res.status(500).json({ success: false, error: 'Distribution interrompue. Rechargez la page pour voir les billets déjà donnés.' });
        }
    });

    /**
     * POST /api/tickets/transfer { ticket_id, owner_contact, recipient_name, recipient_contact, channel: 'email'|'wa' }
     * Le détenteur du billet (sa référence + l'e-mail ou le numéro auquel il est lié) le cède ; l'ancien
     * billet est invalidé et un nouveau est émis au nom du destinataire.
     */
    app.post('/api/tickets/transfer', transferLimiter, async (req, res) => {
        try {
            const ticketId = String(req.body?.ticket_id || '').trim();
            const name = String(req.body?.recipient_name || '').trim().slice(0, 200);
            const channel = req.body?.channel === 'wa' ? 'wa' : 'email';
            const contact = channel === 'wa'
                ? String(req.body?.recipient_contact || '').replace(/[^\d+]/g, '')
                : String(req.body?.recipient_contact || '').trim().toLowerCase();

            if (!ticketId || !name) return res.status(400).json({ success: false, error: 'Billet et destinataire requis.' });
            if (channel === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) {
                return res.status(400).json({ success: false, error: 'Adresse email invalide.' });
            }
            if (channel === 'wa' && !/^\+?\d{8,15}$/.test(contact)) {
                return res.status(400).json({ success: false, error: 'Numéro WhatsApp invalide.' });
            }

            // Preuve que le billet est le sien : « Mes billets » déjà ouvert sur ce téléphone (jeton signé),
            // sinon le code reçu sur le contact de l'achat. Connaître la référence et le contact ne suffit plus
            // (référence visible sur une photo du billet, contact souvent connu de l'entourage).
            const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
            let owner = bearer ? await readWalletToken(bearer) : null;
            if (!owner) {
                const claimed = normalizeIdentifier(req.body?.owner_contact).slice(0, 320);
                if (!claimed) return res.status(400).json({ success: false, error: "Indiquez l'e-mail ou le numéro utilisé à l'achat." });
                const code = String(req.body?.code || '').trim();
                if (!code) return res.status(401).json({ success: false, code: 'VERIFY', error: 'Saisissez le code reçu pour confirmer le transfert.' });
                if (!(await verifyOtp(claimed, 'tickets', code, { consume: true }))) {
                    return res.status(400).json({ success: false, code: 'VERIFY', error: 'Code incorrect ou expiré.' });
                }
                owner = claimed;
            }

            const { data, error } = await supabase.rpc('transfer_ticket', {
                p_ticket_id: ticketId, p_owner_contact: owner, p_new_name: name, p_new_contact: contact,
            });
            if (error) throw error;
            if (!data?.success) return res.status(400).json({ success: false, error: data?.error || 'Transfert impossible.' });

            const newId = data.new_ticket_id;
            const info = await transferredTicketInfo(data.event_id, data.ticket_type);
            const { eventTitle, eventDate, location, ticketType } = info;
            const from = data.from_name ? `${data.from_name} vous a transféré` : 'Vous avez reçu';
            const qrUrl = ticketQrUrl(newId);
            const message = `🎟️ *Nouveau billet Babipass*\n\nBonjour ${firstName(name)} !\n${from} un billet à votre nom :\n\n*${eventTitle}*\n📅 ${eventDate}\n📍 ${location}\n🏷️ ${ticketType}\n👤 ${name}\nRéf. ${newId}\n\nPrésentez ce QR code à l'entrée.\nTous vos billets : https://babipass.com/tickets\n\n_Babipass_`;

            try {
                if (channel === 'wa') {
                    const { error: waError } = await supabase.from('whatsapp_queue').insert([{
                        phone: contact, message, media_url: qrUrl,
                        // Modèle Meta « billet_transfert » : prénom, « X vous a transféré », événement, date, lieu, catégorie, référence.
                        template: 'billet_transfert',
                        params: [firstName(name), from, eventTitle, eventDate, location, `${ticketType} · ${name}`, newId],
                    }]);
                    if (waError) throw waError;
                } else {
                    await sendTransferredTicketEmail(from, info, { id: newId, name, email: contact });
                }
                // L'ancien titulaire est prévenu (e-mail) : un transfert qu'il n'a pas fait se voit tout de suite.
                if (owner.includes('@')) {
                    await enqueueEmail(owner, `Votre billet pour ${eventTitle} a été transféré`,
                        `<p>Bonjour,</p><p>Votre billet <b>${escapeHtml(ticketId)}</b> pour <b>${escapeHtml(eventTitle)}</b> a été transféré à <b>${escapeHtml(name)}</b>. Son ancien QR code ne fonctionne plus.</p><p>Ce n'est pas vous ? Écrivez-nous tout de suite à support@babipass.com.</p><p>Babipass</p>`);
                } else if (/^\+?\d{8,15}$/.test(owner)) {
                    // Modèle Meta « transfert_alerte » : référence, événement, destinataire.
                    const { error: alertError } = await supabase.from('whatsapp_queue').insert([{
                        phone: owner, template: 'transfert_alerte', params: [ticketId, eventTitle, name],
                        message: `Bonjour, votre billet ${ticketId} pour ${eventTitle} a été transféré à ${name}. L'ancien QR code ne fonctionne plus.\n\nCe n'est pas vous ? Contactez-nous immédiatement en répondant à ce message.\n\n_Babipass_`,
                    }]);
                    if (alertError) throw alertError;
                }
            } catch (notifyErr) {
                console.error('[Transfer] Notification échouée:', notifyErr.message);
            }

            return res.json({ success: true, new_ticket_id: newId, event_id: data.event_id, ticket_type: data.ticket_type });
        } catch (err) {
            console.error('[Transfer] Error:', err);
            return res.status(500).json({ success: false, error: 'Erreur lors du transfert.' });
        }
    });
}

module.exports = { registerScannerRoutes };
