// Envois d'argent par Jèko (API transferts), déclenchés par un admin : avances et reversements
// organisateurs, retraits ambassadeurs, retraits de collectes. Mobile Money uniquement.
//
// Règles (doc Jèko « Gérer les échecs de transfert ») :
//  - la base réserve l'envoi (ligne payouts) avant tout appel : un seul envoi actif par demande ;
//  - la référence Jèko est l'id de cette ligne : un renvoi est refusé par Jèko (409) ;
//  - on n'appelle jamais deux fois Jèko pour une même ligne : si la réponse se perd (réseau, 5xx),
//    la ligne reste « en cours » et le webhook ou la vérification périodique la clôt ;
//  - un échec explicite de Jèko (400/403/404/422) clôt la ligne en « erreur » : la demande reste à payer.

const JEKO_API = 'https://api.jeko.africa/partner_api';
const KINDS = ['advance', 'organizer_payout', 'ambassador', 'fundraising', 'refund'];

// Messages admin pour les erreurs documentées par Jèko.
const JEKO_ERRORS = {
    insufficient_balance: 'Solde Jèko insuffisant (montant + frais). Rechargez le compte Jèko puis réessayez.',
    transfer_failed: "L'opérateur a refusé l'envoi (numéro inactif ou incorrect ?). Vérifiez le numéro puis réessayez.",
    contact_not_found: 'Bénéficiaire introuvable chez Jèko.',
    store_not_found: 'Boutique Jèko introuvable : vérifiez le storeId dans Configurations API.',
    validation_error: 'Données refusées par Jèko (montant minimum, numéro…).',
    unauthorized: 'Clés API Jèko invalides.',
    forbidden: "Envoi refusé par Jèko : l'envoi d'argent (payout) n'est peut-être pas activé sur le compte.",
    forbidden_action: "Envoi refusé par Jèko : l'envoi d'argent (payout) n'est peut-être pas activé sur le compte.",
    partner_api_ip_not_whitelisted: "L'adresse du serveur n'est pas autorisée dans Jèko (Paramètres → API & Webhooks).",
    business_not_enabled_for_api_access: "L'accès API du compte Jèko n'est pas activé.",
};

function jekoErrorMessage(status, data) {
    const id = data?.id || '';
    return JEKO_ERRORS[id] || `Jèko a refusé l'envoi (${status}${id ? ` ${id}` : ''}).`;
}

function registerPayoutRoutes(app, { supabase, getSetting, getAuthenticatedUser, rateLimit }) {
    const limiter = rateLimit({
        prefix: 'payouts', windowMs: 60 * 1000, max: 30,
        message: { success: false, error: 'Trop de demandes. Patientez une minute.' }, standardHeaders: true, legacyHeaders: false,
    });

    async function jekoFetch(path, options = {}) {
        const config = await getSetting('jeko_config');
        if (!config?.apiKey || !config?.apiKeyId || !config?.storeId) throw new Error('Configuration Jèko manquante.');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30000);
        try {
            const response = await fetch(`${JEKO_API}${path.replace('{storeId}', config.storeId)}`, {
                ...options,
                headers: { 'X-API-KEY': config.apiKey, 'X-API-KEY-ID': config.apiKeyId, 'Content-Type': 'application/json' },
                signal: controller.signal,
            });
            const text = await response.text();
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
            return { status: response.status, ok: response.ok, data, storeId: config.storeId };
        } finally {
            clearTimeout(timer);
        }
    }

    async function requireAdmin(req, res) {
        const user = await getAuthenticatedUser(req);
        if (!user) { res.status(401).json({ success: false, error: 'Authentification requise.' }); return null; }
        const { data } = await supabase.from('profiles').select('role').eq('id', user.id).maybeSingle();
        if (String(data?.role || '').toUpperCase() !== 'ADMIN') { res.status(403).json({ success: false, error: 'Réservé aux administrateurs.' }); return null; }
        return user;
    }

    function readInput(body) {
        const kind = String(body?.kind || '');
        const sourceId = String(body?.source_id || '').slice(0, 64);
        if (!KINDS.includes(kind) || !/^[0-9a-f-]{36}$/i.test(sourceId)) return null;
        const expected = body?.expected == null ? null : Number(body.expected);
        return { kind, sourceId, expected: Number.isFinite(expected) ? expected : null };
    }

    // Remboursement : numéro et opérateur qui ont payé, lus chez Jèko (paiement d'origine). Sinon rien.
    async function payerOf(kind, sourceId) {
        if (kind !== 'refund') return {};
        const { data: tx } = await supabase.from('transactions').select('order_id').eq('id', sourceId).maybeSingle();
        if (!tx?.order_id) return {};
        const { data: order } = await supabase.from('orders').select('provider, provider_ref').eq('id', tx.order_id).maybeSingle();
        if (order?.provider !== 'jeko' || !order.provider_ref) return {};
        const { ok, data } = await jekoFetch(`/payment_requests/${encodeURIComponent(order.provider_ref)}`);
        if (!ok || data?.status !== 'success') return {};
        return { p_payer_method: data.paymentMethod || null, p_payer_phone: data.transaction?.counterpartIdentifier || null };
    }

    const cents = fcfa => Math.round(Number(fcfa) * 100);
    const fromCents = c => (c == null ? null : Math.round(Number(c)) / 100);

    // Clôt un envoi d'après l'état réel du transfert chez Jèko (jamais d'après le seul webhook).
    async function settleFromJeko(payout) {
        if (!payout.jeko_transfer_id) return null;
        const { ok, data } = await jekoFetch(`/transfers/${encodeURIComponent(payout.jeko_transfer_id)}`);
        if (!ok || !data?.status || data.status === 'pending') return null;
        const { data: result } = await supabase.rpc('payout_finish', {
            p_id: payout.id,
            p_success: data.status === 'success',
            p_transfer_id: data.id || null,
            p_fee: fromCents(data.fees?.amount),
            p_error: data.status === 'success' ? null : "L'opérateur a refusé l'envoi.",
        });
        return result;
    }

    /** POST /api/admin/payouts/preview { kind, source_id } — montant, frais, bénéficiaire, solde Jèko. */
    app.post('/api/admin/payouts/preview', limiter, async (req, res) => {
        try {
            const admin = await requireAdmin(req, res);
            if (!admin) return;
            const input = readInput(req.body);
            if (!input) return res.status(400).json({ success: false, error: 'Demande invalide.' });
            const { data, error } = await supabase.rpc('payout_prepare', { p_admin: admin.id, p_kind: input.kind, p_source_id: input.sourceId, p_expected: null, p_dry_run: true, ...(await payerOf(input.kind, input.sourceId)) });
            if (error) throw error;
            if (!data?.ok) return res.json({ success: false, error: data?.error || 'Envoi impossible.' });
            let balance = null;
            try {
                const b = await jekoFetch('/stores/{storeId}/balance');
                if (b.ok) balance = fromCents(b.data?.amount);
            } catch { /* solde facultatif dans l'aperçu */ }
            return res.json({ success: true, preview: data, balance });
        } catch (err) {
            console.error('[Payout] Aperçu échoué:', err.message);
            return res.status(500).json({ success: false, error: 'Aperçu indisponible.' });
        }
    });

    /** POST /api/admin/payouts { kind, source_id, expected } — réserve puis envoie par Jèko. */
    app.post('/api/admin/payouts', limiter, async (req, res) => {
        let reserved = null;
        try {
            const admin = await requireAdmin(req, res);
            if (!admin) return;
            const input = readInput(req.body);
            if (!input || input.expected == null) return res.status(400).json({ success: false, error: 'Demande invalide.' });

            const { data: prep, error } = await supabase.rpc('payout_prepare', { p_admin: admin.id, p_kind: input.kind, p_source_id: input.sourceId, p_expected: input.expected, p_dry_run: false, ...(await payerOf(input.kind, input.sourceId)) });
            if (error) throw error;
            if (!prep?.ok) return res.json({ success: false, error: prep?.error || 'Envoi impossible.' });
            reserved = prep.payout_id;

            let jeko;
            try {
                const { storeId } = await getSetting('jeko_config');
                jeko = await jekoFetch('/transfers', {
                    method: 'POST',
                    body: JSON.stringify({
                        storeId,
                        amountCents: cents(prep.sent_amount),
                        currency: 'XOF',
                        name: String(prep.beneficiary_name).slice(0, 255),
                        paymentMethod: prep.method,
                        identifier: { reference: prep.beneficiary },
                        description: `Babipass · ${prep.label}`.slice(0, 255),
                        reference: prep.payout_id,
                    }),
                });
            } catch (netErr) {
                // Réponse perdue : l'envoi a peut-être eu lieu. On ne renvoie pas ; le webhook (référence) tranchera.
                console.error('[Payout] Réponse Jèko perdue:', prep.payout_id, netErr.message);
                return res.json({ success: true, status: 'processing', message: "Envoi transmis, confirmation de Jèko en attente. Ne relancez pas : vérifiez d'abord le tableau de bord Jèko." });
            }

            if (jeko.ok && jeko.data?.id) {
                const status = jeko.data.status;
                await supabase.rpc('payout_set_transfer', { p_id: prep.payout_id, p_transfer_id: String(jeko.data.id) });
                if (status === 'success' || status === 'error') {
                    await supabase.rpc('payout_finish', {
                        p_id: prep.payout_id, p_success: status === 'success', p_transfer_id: String(jeko.data.id),
                        p_fee: fromCents(jeko.data.fees?.amount), p_error: status === 'error' ? "L'opérateur a refusé l'envoi." : null,
                    });
                    return res.json(status === 'success'
                        ? { success: true, status: 'success', message: `${prep.sent_amount} FCFA envoyés à ${prep.beneficiary}.` }
                        : { success: false, status: 'error', error: "L'opérateur a refusé l'envoi. La demande reste à payer." });
                }
                return res.json({ success: true, status: 'processing', message: "Envoi accepté par Jèko, confirmation de l'opérateur en cours." });
            }

            if (jeko.status === 409) {
                // Référence déjà utilisée : l'envoi existe chez Jèko. On attend sa confirmation.
                return res.json({ success: true, status: 'processing', message: 'Envoi déjà transmis à Jèko, confirmation en attente.' });
            }
            if (jeko.status >= 500) {
                console.error('[Payout] Jèko 5xx:', prep.payout_id, jeko.status, jeko.data);
                return res.json({ success: true, status: 'processing', message: "Jèko n'a pas répondu clairement. Vérifiez le tableau de bord Jèko avant tout nouvel essai." });
            }
            const message = jekoErrorMessage(jeko.status, jeko.data);
            console.error('[Payout] Refus Jèko:', prep.payout_id, jeko.status, jeko.data);
            await supabase.rpc('payout_finish', { p_id: prep.payout_id, p_success: false, p_error: message });
            return res.json({ success: false, status: 'error', error: message });
        } catch (err) {
            console.error('[Payout] Envoi échoué:', reserved, err.message);
            return res.status(500).json({ success: false, error: reserved ? 'Erreur après réservation : vérifiez le tableau de bord Jèko avant tout nouvel essai.' : 'Envoi impossible.' });
        }
    });

    /** Notification Jèko d'un transfert (signature déjà vérifiée par le webhook commun). */
    async function handleTransferWebhook(details) {
        let payout = null;
        if (/^[0-9a-f-]{36}$/i.test(String(details?.reference || ''))) {
            ({ data: payout } = await supabase.from('payouts').select('*').eq('id', details.reference).maybeSingle());
        }
        if (!payout && details?.id) {
            ({ data: payout } = await supabase.from('payouts').select('*').eq('jeko_transfer_id', String(details.id)).maybeSingle());
        }
        if (!payout || payout.status !== 'processing') return;
        if (!payout.jeko_transfer_id && details?.id) {
            await supabase.rpc('payout_set_transfer', { p_id: payout.id, p_transfer_id: String(details.id) });
            payout.jeko_transfer_id = String(details.id);
        }
        await settleFromJeko(payout);
    }

    // Vérification périodique des envois en cours (webhook perdu).
    async function reconcilePayouts() {
        try {
            const { data } = await supabase.from('payouts').select('*').eq('status', 'processing')
                .not('jeko_transfer_id', 'is', null).lt('created_at', new Date(Date.now() - 60 * 1000).toISOString()).limit(50);
            for (const payout of data || []) {
                try { await settleFromJeko(payout); } catch (e) { console.error('[Payout] Vérification échouée:', payout.id, e.message); }
            }
        } catch (err) {
            console.error('[Payout] Réconciliation échouée:', err.message);
        }
    }
    setInterval(reconcilePayouts, 5 * 60 * 1000).unref();

    return { handleTransferWebhook, reconcilePayouts };
}

console.assert(jekoErrorMessage(400, { id: 'insufficient_balance' }).startsWith('Solde Jèko insuffisant')
    && jekoErrorMessage(418, {}) === "Jèko a refusé l'envoi (418).", 'jekoErrorMessage');

module.exports = { registerPayoutRoutes, jekoErrorMessage };
