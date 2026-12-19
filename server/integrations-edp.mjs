// ============================================================================
// ZapFlow OS — Integração Nível 1 com Homologação Projetos EDP
// Endpoint isolado: POST /api/integrations/edp/events
// - Autenticação obrigatória via X-Integration-Token (timing-safe vs INTEGRATION_SHARED_TOKEN)
// - Idempotência persistida em SQLite via Idempotency-Key (fallback: event_id)
// - Upsert automático de card no Kanban operacional (orders) vinculado ao contato do PARCEIRO
//   (nunca ao cliente final)
// - Criação automática das etapas EDP no funil e no quadro operacional
// - Notificação WhatsApp apenas para parceiro_telefone e/ou equipe_interna_telefones
//   (se WhatsApp não estiver conectado, registra como pendente + nota interna, mantendo HTTP 200)
// ============================================================================

import crypto from 'node:crypto';
import { aoAbrirUnidade, db, getSetting, setSetting, uid } from './db.mjs';
import { recordKanbanHistory } from './kanban.mjs';
import { contatoPorTelefone, digitos, telefoneIncompleto, telefoneParaGuardar } from './telefone.mjs';

export const EDP_FUNIL_ID = 'edp_projetos';
export const EDP_FUNIL_NOME = 'Projetos EDP';

export const EDP_STATUS_STAGES = [
  { status: 'RASCUNHO', stageId: 'edp_rascunho', label: 'Rascunho' },
  { status: 'EM_ELABORACAO', stageId: 'edp_em_elaboracao', label: 'Em Elaboração' },
  { status: 'AGUARDANDO_ASSINATURA', stageId: 'edp_aguardando_assinatura', label: 'Aguardando Assinatura' },
  { status: 'PROTOCOLADO', stageId: 'edp_protocolado', label: 'Protocolado' },
  { status: 'PENDENCIA', stageId: 'edp_pendencia', label: 'Pendência' },
  { status: 'APROVADO', stageId: 'edp_aprovado', label: 'Aprovado' },
  { status: 'CONCLUIDO', stageId: 'edp_concluido', label: 'Concluído' },
];

const STATUS_MAP = new Map(EDP_STATUS_STAGES.map((s) => [s.status, s]));
const ALLOWED_EVENT_TYPES = new Set(['project.created', 'project.status_changed']);

// Quem deve ser notificado por status (somente parceiro e/ou equipe interna; NUNCA cliente final).
const NOTIFY_RULES = {
  RASCUNHO: { parceiro: false, equipe: true },
  EM_ELABORACAO: { parceiro: false, equipe: true },
  AGUARDANDO_ASSINATURA: { parceiro: true, equipe: true },
  PROTOCOLADO: { parceiro: true, equipe: true },
  PENDENCIA: { parceiro: true, equipe: true },
  APROVADO: { parceiro: true, equipe: true },
  CONCLUIDO: { parceiro: true, equipe: true },
};

export function initEdpIntegrationSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS edp_integration_events (
      idempotency_key TEXT PRIMARY KEY,
      event_id TEXT,
      event_type TEXT NOT NULL,
      project_id TEXT NOT NULL,
      status_novo TEXT,
      zapflow_card_id TEXT,
      zapflow_contact_id TEXT,
      notification_status TEXT NOT NULL DEFAULT 'skipped',
      response_json TEXT NOT NULL,
      occurred_at TEXT,
      received_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS edp_project_cards (
      edp_project_id TEXT PRIMARY KEY,
      zapflow_card_id TEXT NOT NULL,
      zapflow_contact_id TEXT NOT NULL,
      edp_company_id TEXT,
      status_atual TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS edp_notifications (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      edp_project_id TEXT NOT NULL,
      zapflow_card_id TEXT NOT NULL,
      zapflow_contact_id TEXT NOT NULL,
      recipient_role TEXT NOT NULL, -- 'parceiro' | 'equipe_interna'
      recipient_phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', -- 'sent' | 'pending' | 'failed'
      message TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_edp_events_project ON edp_integration_events(project_id, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_edp_notifications_card ON edp_notifications(zapflow_card_id, created_at DESC);
  `);
}

aoAbrirUnidade(initEdpIntegrationSchema);

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

export function verifyIntegrationToken(providedToken, expectedToken) {
  if (!expectedToken) return { ok: false, status: 503, error: 'Integração EDP não configurada (INTEGRATION_SHARED_TOKEN ausente).' };
  const provided = String(providedToken || '').trim();
  if (!provided) return { ok: false, status: 401, error: 'Header X-Integration-Token obrigatório.' };
  const a = sha256Buffer(provided);
  const b = sha256Buffer(String(expectedToken));
  if (!crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: 'Token de integração inválido.' };
  }
  return { ok: true };
}

function ensureEdpKanbanColumns() {
  // 1) Garante as etapas EDP no funil comercial dedicado ("Projetos EDP")
  try {
    const existingFunil = db.prepare('SELECT id, etapas_json FROM funis WHERE id = ?').get(EDP_FUNIL_ID);
    const now = new Date().toISOString();
    const desiredStages = EDP_STATUS_STAGES.map((s) => ({ id: s.stageId, label: s.label }));
    if (!existingFunil) {
      const ordem = Number(db.prepare('SELECT COALESCE(MAX(ordem), 0) + 1 AS o FROM funis').get()?.o || 1);
      db.prepare(
        'INSERT INTO funis (id, nome, etapas_json, ordem, arquivado, criado_em, atualizado_em) VALUES (?, ?, ?, ?, 0, ?, ?)'
      ).run(EDP_FUNIL_ID, EDP_FUNIL_NOME, JSON.stringify(desiredStages), ordem, now, now);
    } else {
      let current = [];
      try {
        current = JSON.parse(existingFunil.etapas_json || '[]');
      } catch {}
      const ids = new Set(current.map((e) => e.id));
      let changed = false;
      for (const st of desiredStages) {
        if (!ids.has(st.id)) {
          current.push(st);
          changed = true;
        }
      }
      if (changed) {
        db.prepare('UPDATE funis SET etapas_json = ?, atualizado_em = ? WHERE id = ?').run(
          JSON.stringify(current),
          now,
          EDP_FUNIL_ID
        );
      }
    }
  } catch {
    // Se a tabela funis ainda não existir por algum motivo isolado, segue com operational_stages.
  }

  // 2) Garante as colunas EDP no Kanban operacional (orders.op_stage)
  const opStages = getSetting('operational_stages', []);
  const list = Array.isArray(opStages) && opStages.length > 0
    ? [...opStages]
    : [
        { id: 'recebido', label: 'Recebido' },
        { id: 'preparo', label: 'Em andamento' },
        { id: 'entrega', label: 'Pronto / Envio' },
        { id: 'concluido', label: 'Concluído' },
      ];
  const existingIds = new Set(list.map((s) => s.id));
  let updated = false;
  for (const st of EDP_STATUS_STAGES) {
    if (!existingIds.has(st.stageId)) {
      list.push({ id: st.stageId, label: st.label });
      updated = true;
    }
  }
  if (updated) {
    setSetting('operational_stages', list);
  }
}

function cleanShortText(val, maxLen = 120) {
  return String(val ?? '').trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function formatProtocolSummary(historico) {
  if (!Array.isArray(historico) || historico.length === 0) return '';
  const last = historico[historico.length - 1];
  if (typeof last === 'string') return cleanShortText(last, 80);
  if (last && typeof last === 'object') {
    const numero = cleanShortText(last.numero || last.protocolo || last.code || '', 60);
    const tipo = cleanShortText(last.tipo || last.type || '', 40);
    return [tipo, numero].filter(Boolean).join(': ');
  }
  return '';
}

function upsertPartnerContact({ project, company, notifyTargets }) {
  const providedContactId = cleanShortText(project.zapflow_contact_id, 120);
  if (providedContactId) {
    const existingById = db.prepare('SELECT id, name, phone FROM contacts WHERE id = ?').get(providedContactId);
    if (existingById) return existingById;
  }

  // Telefone SEMPRE do parceiro/integrador — NUNCA do cliente final.
  const rawPartnerPhone = notifyTargets?.parceiro_telefone || company?.telefone_notificacao || '';
  const normalizedPhone = telefoneParaGuardar(rawPartnerPhone);

  if (normalizedPhone && !telefoneIncompleto(normalizedPhone)) {
    const existingByPhone = contatoPorTelefone(db, normalizedPhone, 'id, name, phone');
    if (existingByPhone) return existingByPhone;
  }

  const companyId = cleanShortText(company?.id, 80);
  const companyName = cleanShortText(company?.nome_fantasia, 120) || (companyId ? `Parceiro EDP #${companyId}` : 'Parceiro EDP');

  // Se não houver telefone válido do parceiro, usa chave sintética única (não discável)
  // para satisfazer UNIQUE NOT NULL em contacts.phone sem misturar com cliente final.
  const syntheticBase = companyId || cleanShortText(project.id, 80) || uid('edp');
  const phoneToStore = normalizedPhone && !telefoneIncompleto(normalizedPhone)
    ? normalizedPhone
    : `edp-parceiro-${syntheticBase.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const existingSynthetic = db.prepare('SELECT id, name, phone FROM contacts WHERE phone = ?').get(phoneToStore);
  if (existingSynthetic) return existingSynthetic;

  const contactId = uid('ct');
  const now = new Date().toISOString();
  const dossier = {
    source: 'edp',
    role: 'parceiro',
    edp_company_id: companyId || null,
    nome_fantasia: companyName,
  };

  db.prepare(
    `INSERT INTO contacts (id, name, phone, stage, niche, deal_value, dossier_json, last_message_at, created_at)
     VALUES (?, ?, ?, 'qualificacao', 'energia_solar', 0, ?, NULL, ?)`
  ).run(contactId, companyName, phoneToStore, JSON.stringify(dossier), now);

  return { id: contactId, name: companyName, phone: phoneToStore };
}

function appendInternalNote(contactId, bodyText) {
  const texto = String(bodyText || '').trim().slice(0, 4000);
  if (!contactId || !texto) return;
  try {
    db.prepare(
      'INSERT INTO notas_internas (id, contact_id, autor_id, autor_nome, corpo, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(uid('nota'), contactId, null, 'Integração EDP', texto, new Date().toISOString());
  } catch {
    // Tabela notas_internas é criada por notas-internas.mjs; em testes isolados pode não existir.
  }
}

function buildNotificationTargets({ statusNovo, notifyTargets, company }) {
  const rule = NOTIFY_RULES[statusNovo] || { parceiro: false, equipe: true };
  const seen = new Set();
  const targets = [];

  const pushTarget = (role, rawPhone) => {
    const d = telefoneParaGuardar(rawPhone);
    if (!d || telefoneIncompleto(d)) return;
    const key = digitos(d);
    if (!key || seen.has(key)) return;
    seen.add(key);
    targets.push({ role, phone: d });
  };

  if (rule.parceiro) {
    pushTarget('parceiro', notifyTargets?.parceiro_telefone || company?.telefone_notificacao || '');
  }
  if (rule.equipe && Array.isArray(notifyTargets?.equipe_interna_telefones)) {
    for (const phone of notifyTargets.equipe_interna_telefones) {
      pushTarget('equipe_interna', phone);
    }
  }
  return targets;
}

function buildNotificationMessage({ eventType, project, company, stageDef, statusAnterior }) {
  const projId = cleanShortText(project.id, 60);
  const clienteNome = cleanShortText(project.cliente_nome, 80) || 'Projeto sem nome';
  const local = [cleanShortText(project.municipio, 60), cleanShortText(project.uf, 4).toUpperCase()].filter(Boolean).join('/');
  const modalidade = cleanShortText(project.modalidade_projeto, 60);
  const parceiro = cleanShortText(company?.nome_fantasia, 80);
  const protocolo = formatProtocolSummary(project.historico_protocolos);

  const lines = [
    eventType === 'project.created'
      ? `[EDP] Novo projeto criado (#${projId})`
      : `[EDP] Atualização de status (#${projId})`,
    `Projeto: ${clienteNome}${local ? ` — ${local}` : ''}`,
    modalidade ? `Modalidade: ${modalidade}` : null,
    parceiro ? `Parceiro: ${parceiro}` : null,
    statusAnterior
      ? `Status: ${statusAnterior} → ${stageDef.label} (${stageDef.status})`
      : `Status: ${stageDef.label} (${stageDef.status})`,
    protocolo ? `Último protocolo: ${protocolo}` : null,
  ].filter(Boolean);

  return lines.join('\n');
}

function isWhatsAppReady(waStatus) {
  if (!waStatus || typeof waStatus !== 'object') return false;
  if (waStatus.status === 'connected') return true;
  if (Number(waStatus.conectados || 0) > 0) return true;
  return false;
}

export function registerEdpIntegrationRoutes(app, { sendWhatsAppText, getWhatsAppStatus } = {}) {
  app.post('/api/integrations/edp/events', async (req, res) => {
    // 1) Autenticação obrigatória (timing-safe)
    const authCheck = verifyIntegrationToken(
      req.headers['x-integration-token'],
      process.env.INTEGRATION_SHARED_TOKEN
    );
    if (!authCheck.ok) {
      return res.status(authCheck.status).json({ ok: false, error: authCheck.error });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const eventType = cleanShortText(body.event_type, 60);
    if (!ALLOWED_EVENT_TYPES.has(eventType)) {
      return res.status(400).json({
        ok: false,
        error: "event_type inválido. Use 'project.created' ou 'project.status_changed'.",
      });
    }

    const project = body.project && typeof body.project === 'object' ? body.project : null;
    const projectId = cleanShortText(project?.id, 120);
    if (!project || !projectId) {
      return res.status(400).json({ ok: false, error: 'Campo project.id obrigatório.' });
    }

    const eventId = cleanShortText(body.event_id, 160) || null;
    const idempotencyKey = cleanShortText(req.headers['idempotency-key'] || eventId || '', 200);
    if (!idempotencyKey) {
      return res.status(400).json({ ok: false, error: 'Header Idempotency-Key (ou event_id) obrigatório.' });
    }

    const statusNovoRaw = cleanShortText(project.status_novo || (eventType === 'project.created' ? 'RASCUNHO' : ''), 40).toUpperCase();
    const stageDef = STATUS_MAP.get(statusNovoRaw);
    if (!stageDef) {
      return res.status(400).json({
        ok: false,
        error: `status_novo inválido: "${statusNovoRaw}". Valores aceitos: ${EDP_STATUS_STAGES.map((s) => s.status).join(', ')}.`,
      });
    }

    const company = body.company && typeof body.company === 'object' ? body.company : {};
    const notifyTargets = body.notify_targets && typeof body.notify_targets === 'object' ? body.notify_targets : {};
    const statusAnterior = cleanShortText(project.status_anterior, 40).toUpperCase() || null;
    const occurredAt = cleanShortText(body.occurred_at, 60) || new Date().toISOString();

    // 2) Idempotência — verifica se este evento já foi processado antes
    const existingEvent = db
      .prepare('SELECT response_json FROM edp_integration_events WHERE idempotency_key = ?')
      .get(idempotencyKey);
    if (existingEvent) {
      let cached = null;
      try {
        cached = JSON.parse(existingEvent.response_json);
      } catch {}
      return res.status(200).json({ ...(cached || { ok: true }), idempotent_replay: true });
    }

    // 3) Upsert transacional do contato do parceiro + card Kanban (orders)
    const now = new Date().toISOString();
    let cardId = null;
    let contact = null;
    let fromStage = null;
    let createdCard = false;

    db.exec('BEGIN');
    try {
      ensureEdpKanbanColumns();

      contact = upsertPartnerContact({ project, company, notifyTargets });

      // Tenta localizar card existente: por zapflow_card_id informado ou pelo mapa edp_project_cards
      const providedCardId = cleanShortText(project.zapflow_card_id, 120);
      let existingCard = providedCardId
        ? db.prepare('SELECT id, op_stage, notes FROM orders WHERE id = ?').get(providedCardId)
        : null;
      if (!existingCard) {
        const mapped = db
          .prepare('SELECT zapflow_card_id FROM edp_project_cards WHERE edp_project_id = ?')
          .get(projectId);
        if (mapped?.zapflow_card_id) {
          existingCard = db.prepare('SELECT id, op_stage, notes FROM orders WHERE id = ?').get(mapped.zapflow_card_id);
        }
      }

      const clienteDisplay = cleanShortText(project.cliente_nome, 100) || `Projeto ${projectId}`;
      const local = [cleanShortText(project.municipio, 60), cleanShortText(project.uf, 4).toUpperCase()].filter(Boolean).join('/');
      const modalidade = cleanShortText(project.modalidade_projeto, 60) || 'Homologação EDP';
      const itemName = `[EDP #${projectId}] ${modalidade}${local ? ` (${local})` : ''}`.slice(0, 180);
      const protocoloResumo = formatProtocolSummary(project.historico_protocolos);

      const summaryLine = [
        `[${now.slice(0, 19).replace('T', ' ')}] ${eventType}`,
        `Status: ${statusAnterior ? `${statusAnterior} -> ` : ''}${stageDef.status} (${stageDef.label})`,
        protocoloResumo ? `Protocolo: ${protocoloResumo}` : null,
      ].filter(Boolean).join(' | ');

      if (existingCard) {
        cardId = existingCard.id;
        fromStage = existingCard.op_stage;
        const mergedNotes = [existingCard.notes, summaryLine].filter(Boolean).join('\n').slice(-4000);
        db.prepare(
          `UPDATE orders
           SET contact_id = ?, customer_name = ?, item_name = ?, op_stage = ?, notes = ?, updated_at = ?
           WHERE id = ?`
        ).run(contact.id, clienteDisplay, itemName, stageDef.stageId, mergedNotes, now, cardId);
      } else {
        cardId = uid('edp');
        createdCard = true;
        db.prepare(
          `INSERT INTO orders (id, contact_id, customer_name, product_id, item_name, quantity, total_amount, op_stage, notes, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, 1, 0, ?, ?, 0, ?, ?)`
        ).run(cardId, contact.id, clienteDisplay, itemName, stageDef.stageId, summaryLine, now, now);
      }

      db.prepare(
        `INSERT INTO edp_project_cards (edp_project_id, zapflow_card_id, zapflow_contact_id, edp_company_id, status_atual, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(edp_project_id) DO UPDATE SET
           zapflow_card_id = excluded.zapflow_card_id,
           zapflow_contact_id = excluded.zapflow_contact_id,
           edp_company_id = excluded.edp_company_id,
           status_atual = excluded.status_atual,
           updated_at = excluded.updated_at`
      ).run(projectId, cardId, contact.id, cleanShortText(company?.id, 80) || null, stageDef.status, now);

      recordKanbanHistory({
        board: 'operational',
        entityId: cardId,
        entityName: itemName,
        fromStage,
        toStage: stageDef.stageId,
        actor: 'edp-integration',
        note: summaryLine,
        meta: {
          source: 'edp',
          edp_project_id: projectId,
          event_type: eventType,
          status_novo: stageDef.status,
          status_anterior: statusAnterior,
          created: createdCard,
        },
      });

      appendInternalNote(contact.id, `${itemName}\n${summaryLine}`);

      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      console.error('[edp-integration] erro ao processar evento:', err?.message || err);
      return res.status(500).json({ ok: false, error: 'Erro interno ao sincronizar projeto EDP.' });
    }

    // 4) Notificação WhatsApp (somente parceiro e/ou equipe interna; nunca falha o HTTP 200)
    const recipients = buildNotificationTargets({ statusNovo: stageDef.status, notifyTargets, company });
    const messageText = buildNotificationMessage({
      eventType,
      project,
      company,
      stageDef,
      statusAnterior,
    });

    let notificationStatus = 'skipped';
    const notificationResults = [];

    if (recipients.length > 0) {
      let waReady = false;
      try {
        const waStatus = typeof getWhatsAppStatus === 'function' ? getWhatsAppStatus() : null;
        waReady = isWhatsAppReady(waStatus);
      } catch {
        waReady = false;
      }

      for (const target of recipients) {
        let rowStatus = 'pending';
        let reason = '';

        if (!waReady || typeof sendWhatsAppText !== 'function') {
          rowStatus = 'pending';
          reason = 'WhatsApp não conectado/configurado; notificação registrada como pendente.';
        } else {
          try {
            const sendRes = await sendWhatsAppText(target.phone, messageText);
            if (sendRes?.sent) {
              rowStatus = 'sent';
            } else {
              rowStatus = 'pending';
              reason = String(sendRes?.reason || 'Envio não realizado; mantido como pendente.').slice(0, 300);
            }
          } catch (err) {
            rowStatus = 'pending';
            reason = String(err?.message || 'Falha no envio WhatsApp; mantido como pendente.').slice(0, 300);
          }
        }

        db.prepare(
          `INSERT INTO edp_notifications (id, idempotency_key, edp_project_id, zapflow_card_id, zapflow_contact_id, recipient_role, recipient_phone, status, message, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(uid('edpn'), idempotencyKey, projectId, cardId, contact.id, target.role, target.phone, rowStatus, messageText, reason, new Date().toISOString());

        notificationResults.push({ role: target.role, status: rowStatus });
      }

      const anySent = notificationResults.some((r) => r.status === 'sent');
      const allSent = notificationResults.every((r) => r.status === 'sent');
      notificationStatus = allSent ? 'sent' : anySent ? 'partial' : 'pending';

      if (!allSent) {
        const pendingNote = `[EDP] Notificação WhatsApp pendente (${notificationResults.filter((r) => r.status !== 'sent').length}/${notificationResults.length} destinatário(s)) — Card #${cardId}\n${messageText}`;
        appendInternalNote(contact.id, pendingNote);
        try {
          const cur = db.prepare('SELECT notes FROM orders WHERE id = ?').get(cardId);
          const merged = [cur?.notes, `[Notificação WA pendente: ${stageDef.status}]`].filter(Boolean).join('\n').slice(-4000);
          db.prepare('UPDATE orders SET notes = ? WHERE id = ?').run(merged, cardId);
        } catch {}
      }
    }

    const responsePayload = {
      ok: true,
      zapflow_card_id: String(cardId),
      zapflow_contact_id: String(contact.id),
      stage_id: stageDef.stageId,
      notification_status: notificationStatus,
    };

    db.prepare(
      `INSERT OR IGNORE INTO edp_integration_events
       (idempotency_key, event_id, event_type, project_id, status_novo, zapflow_card_id, zapflow_contact_id, notification_status, response_json, occurred_at, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      idempotencyKey,
      eventId,
      eventType,
      projectId,
      stageDef.status,
      String(cardId),
      String(contact.id),
      notificationStatus,
      JSON.stringify(responsePayload),
      occurredAt,
      new Date().toISOString()
    );

    return res.status(200).json(responsePayload);
  });
}
