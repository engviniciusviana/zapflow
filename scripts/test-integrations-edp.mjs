import assert from 'node:assert/strict';
import { startTestServer } from './lib/servidor-de-teste.mjs';

const TOKEN = 'edp-secret-test-token-123456';

async function runTests() {
  // ── 1) Sem INTEGRATION_SHARED_TOKEN configurado => 503 ────────────────────
  {
    const srv = await startTestServer({ env: { INTEGRATION_SHARED_TOKEN: '' } });
    try {
      const r = await srv.api('/api/integrations/edp/events', {
        method: 'POST',
        headers: { 'X-Integration-Token': TOKEN, 'Idempotency-Key': 'k-503' },
        body: {
          event_id: 'evt-503',
          event_type: 'project.created',
          project: { id: 'p-1', cliente_nome: 'Cliente Teste', status_novo: 'RASCUNHO' },
        },
      });
      assert.equal(r.status, 503, `Esperado 503 sem token configurado, veio ${r.status}: ${r.text}`);
      assert.equal(r.json?.ok, false);
    } finally {
      srv.stop();
    }
  }

  // ── 2) Com INTEGRATION_SHARED_TOKEN configurado ─────────────────────────────
  const srv = await startTestServer({ env: { INTEGRATION_SHARED_TOKEN: TOKEN } });
  try {
    // 2a) Sem header X-Integration-Token => 401
    let r = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'k-401-missing' },
      body: {
        event_id: 'evt-1',
        event_type: 'project.created',
        project: { id: 'p-1', status_novo: 'RASCUNHO' },
      },
    });
    assert.equal(r.status, 401, `Esperado 401 sem header, veio ${r.status}`);

    // 2b) Token errado (tamanho diferente e igual) => 401
    r = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': 'errado', 'Idempotency-Key': 'k-401-short' },
      body: {
        event_id: 'evt-1',
        event_type: 'project.created',
        project: { id: 'p-1', status_novo: 'RASCUNHO' },
      },
    });
    assert.equal(r.status, 401);

    r = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': 'X'.repeat(TOKEN.length), 'Idempotency-Key': 'k-401-same-len' },
      body: {
        event_id: 'evt-1',
        event_type: 'project.created',
        project: { id: 'p-1', status_novo: 'RASCUNHO' },
      },
    });
    assert.equal(r.status, 401);

    // 2c) Validação de payload => 400
    r = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': TOKEN, 'Idempotency-Key': 'k-400-type' },
      body: { event_type: 'unknown.event', project: { id: 'p-1', status_novo: 'RASCUNHO' } },
    });
    assert.equal(r.status, 400);

    r = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': TOKEN, 'Idempotency-Key': 'k-400-status' },
      body: { event_type: 'project.created', project: { id: 'p-1', status_novo: 'STATUS_INVALIDO' } },
    });
    assert.equal(r.status, 400);

    r = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': TOKEN },
      body: { event_type: 'project.created', project: { id: 'p-1', status_novo: 'RASCUNHO' } },
    });
    assert.equal(r.status, 400);

    // 2d) project.created válido => 200 + cria card e contato do PARCEIRO + WA pendente
    const createdPayload = {
      event_id: 'evt-create-1',
      event_type: 'project.created',
      occurred_at: '2026-12-19T01:00:00Z',
      project: {
        id: 'proj-101',
        cliente_nome: 'Usina Solar Fazenda Boa Vista',
        municipio: 'Vitória',
        uf: 'ES',
        modalidade_projeto: 'Autoconsumo Local',
        status_anterior: null,
        status_novo: 'RASCUNHO',
        historico_protocolos: [],
        zapflow_card_id: null,
        zapflow_contact_id: null,
      },
      company: {
        id: 'comp-10',
        nome_fantasia: 'Integradora Capixaba Solar',
        telefone_notificacao: '27999990001',
      },
      notify_targets: {
        parceiro_telefone: '27999990001',
        equipe_interna_telefones: ['27999990099'],
      },
    };

    const c1 = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': TOKEN, 'Idempotency-Key': 'idem-create-101' },
      body: createdPayload,
    });
    assert.equal(c1.status, 200, `Esperado 200, veio ${c1.status}: ${c1.text}`);
    assert.equal(c1.json?.ok, true);
    assert.ok(typeof c1.json?.zapflow_card_id === 'string' && c1.json.zapflow_card_id.length > 0);
    assert.ok(typeof c1.json?.zapflow_contact_id === 'string' && c1.json.zapflow_contact_id.length > 0);
    assert.equal(c1.json?.stage_id, 'edp_rascunho');
    assert.equal(c1.json?.notification_status, 'pending');

    const cardId1 = c1.json.zapflow_card_id;
    const contactId1 = c1.json.zapflow_contact_id;

    // 2e) Retry idempotente com a mesma Idempotency-Key => replay sem duplicar
    const c1Replay = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': TOKEN, 'Idempotency-Key': 'idem-create-101' },
      body: createdPayload,
    });
    assert.equal(c1Replay.status, 200);
    assert.equal(c1Replay.json?.idempotent_replay, true);
    assert.equal(c1Replay.json?.zapflow_card_id, cardId1);
    assert.equal(c1Replay.json?.zapflow_contact_id, contactId1);

    // 2f) Verifica contato vinculado é o parceiro (e não cliente final) e colunas criadas
    const boot = await srv.api('/api/bootstrap');
    assert.equal(boot.status, 200);
    const partnerContact = boot.json.contacts.find((c) => c.id === contactId1);
    assert.ok(partnerContact, 'Contato do parceiro deve existir em contacts');
    assert.equal(partnerContact.name, 'Integradora Capixaba Solar');
    assert.equal(partnerContact.phone, '5527999990001');

    const orderCard = boot.json.orders.find((o) => o.id === cardId1);
    assert.ok(orderCard, 'Card do projeto deve existir em orders');
    assert.equal(orderCard.contact_id, contactId1);
    assert.equal(orderCard.op_stage, 'edp_rascunho');

    // 2g) Transição de status sem passar zapflow_card_id => atualiza o MESMO card
    const u1 = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': TOKEN, 'Idempotency-Key': 'idem-status-101-proto' },
      body: {
        event_id: 'evt-status-1',
        event_type: 'project.status_changed',
        occurred_at: '2026-12-19T02:00:00Z',
        project: {
          id: 'proj-101',
          cliente_nome: 'Usina Solar Fazenda Boa Vista',
          municipio: 'Vitória',
          uf: 'ES',
          modalidade_projeto: 'Autoconsumo Local',
          status_anterior: 'RASCUNHO',
          status_novo: 'PROTOCOLADO',
          historico_protocolos: [{ tipo: 'EDP', numero: 'PROT-2026-9988' }],
        },
        company: {
          id: 'comp-10',
          nome_fantasia: 'Integradora Capixaba Solar',
          telefone_notificacao: '27999990001',
        },
        notify_targets: {
          parceiro_telefone: '27999990001',
          equipe_interna_telefones: ['27999990099'],
        },
      },
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.json?.zapflow_card_id, cardId1);
    assert.equal(u1.json?.zapflow_contact_id, contactId1);
    assert.equal(u1.json?.stage_id, 'edp_protocolado');
    assert.equal(u1.json?.notification_status, 'pending');

    // 2h) Segundo projeto do mesmo parceiro => MESMO contato, NOVO card
    const c2 = await srv.api('/api/integrations/edp/events', {
      method: 'POST',
      headers: { 'X-Integration-Token': TOKEN, 'Idempotency-Key': 'idem-create-102' },
      body: {
        event_id: 'evt-create-2',
        event_type: 'project.created',
        project: {
          id: 'proj-102',
          cliente_nome: 'Comércio Central Ltda',
          municipio: 'Vila Velha',
          uf: 'ES',
          modalidade_projeto: 'Geração Compartilhada',
          status_novo: 'EM_ELABORACAO',
        },
        company: {
          id: 'comp-10',
          nome_fantasia: 'Integradora Capixaba Solar',
          telefone_notificacao: '27999990001',
        },
        notify_targets: {
          parceiro_telefone: '27999990001',
          equipe_interna_telefones: ['27999990099'],
        },
      },
    });
    assert.equal(c2.status, 200);
    assert.equal(c2.json?.zapflow_contact_id, contactId1);
    assert.notEqual(c2.json?.zapflow_card_id, cardId1);
    assert.equal(c2.json?.stage_id, 'edp_em_elaboracao');

    // 2i) Confirma histórico operacional e quantidade de cards
    const boot2 = await srv.api('/api/bootstrap');
    const edpOrders = boot2.json.orders.filter((o) => o.contact_id === contactId1);
    assert.equal(edpOrders.length, 2, 'Devem existir exatamente 2 cards (sem duplicação por retry)');

    const edpHist = boot2.json.kanbanHistory.filter((h) => h.entity_id === cardId1);
    assert.ok(edpHist.length >= 2, 'Histórico Kanban deve registrar criação e transição');

    const stages = boot2.json.operationalStages || [];
    for (const stageId of [
      'edp_rascunho',
      'edp_em_elaboracao',
      'edp_aguardando_assinatura',
      'edp_protocolado',
      'edp_pendencia',
      'edp_aprovado',
      'edp_concluido',
    ]) {
      assert.ok(stages.some((s) => s.id === stageId), `Coluna operacional ${stageId} deve existir`);
    }

    console.log('✓ Todos os testes da integração EDP passaram!');
  } finally {
    srv.stop();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
