/**
 * ZapFlow Rede, Fase 1: cargos, permissões, gestor de equipe e auditoria.
 *   node scripts/test-rede-permissoes.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer } from './lib/servidor-de-teste.mjs';

process.env.NODE_ENV = 'test';
process.env.ZAPFLOW_TEST_MEMORY = '1';
const { permissaoDaRota } = await import('../server/permissoes.mjs');
const { registrarAuditoria, verificarAuditoria } = await import('../server/auditoria.mjs');
const { redeDb } = await import('../server/rede.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function rotas() {
  const out = new Set();
  const andar = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (f.isDirectory()) andar(path.join(d, f.name));
      else if (f.name.endsWith('.mjs')) for (const m of fs.readFileSync(path.join(d, f.name), 'utf8').matchAll(/app\.(get|post|put|patch|delete)\(\s*['`]([^'`$]+)['`]/g)) out.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
  };
  andar(path.join(ROOT, 'server'));
  return [...out].sort();
}

// ─── 1. Nenhuma rota da API fica sem permissão definida ────────────────
// Públicas, e a rota que só existe nos testes do WhatsApp de mentira.
const PUBLICAS = /^\/api\/(auth\/|health$|whatsapp\/webhook$|integrations\/google-calendar\/callback$|integrations\/edp\/events$|_teste\/)/;
const todas = rotas().filter((r) => r.split(' ')[1].startsWith('/api/'));
const semRegra = todas.filter((r) => {
  const [m, p] = r.split(' ');
  return !PUBLICAS.test(p) && !permissaoDaRota(m, p.replace(/:[a-zA-Z]+/g, 'x'));
});
assert.deepEqual(semRegra, [], `rotas sem permissão definida:\n${semRegra.join('\n')}`);

// ─── 2. Auditoria: só de inclusão e com corrente verificável ───────────
registrarAuditoria({ tipo: 'escrita', userNome: 'Teste', caminho: '/x', detalhe: { senha: 'segredo123', nome: 'ok' } });
registrarAuditoria({ tipo: 'escrita', userNome: 'Teste', caminho: '/y' });
assert.throws(() => redeDb.prepare("UPDATE rede_auditoria SET user_nome = 'Outro'").run(), /só de inclusão/, 'UPDATE recusado pelo banco');
assert.throws(() => redeDb.prepare('DELETE FROM rede_auditoria').run(), /só de inclusão/, 'DELETE recusado pelo banco');
assert.ok(!redeDb.prepare('SELECT detalhe FROM rede_auditoria').all().some((r) => String(r.detalhe).includes('segredo123')), 'senha não vai para a auditoria');
assert.equal(verificarAuditoria().integra, true);
// Mesmo quem mexe no arquivo por fora (tirando a trava) é pego pela corrente.
redeDb.exec('DROP TRIGGER aud_sem_update');
redeDb.prepare("UPDATE rede_auditoria SET user_nome = 'Adulterado' WHERE seq = 1").run();
const v = verificarAuditoria();
assert.equal(v.integra, false, 'adulteração detectada');
assert.equal(v.quebradoEm, 1);

// ─── Servidor ───────────────────────────────────────────────────────────
const { api, stop, novoCliente } = await startTestServer();
try {
  const cargos = (await api('/api/rede/cargos')).json.cargos;
  const cargo = (nome) => cargos.find((c) => c.nome === nome);
  for (const n of ['Gestor de unidade', 'Atendente', 'Vendedor', 'Financeiro']) assert.ok(cargo(n), `modelo "${n}" pronto`);

  const emp = await api('/api/rede/empresas', { method: 'POST', body: { nome: 'Clínica', unidade: { nome: 'Centro', uf: 'MG' } } });
  const U = emp.json.unidade.id;
  const outra = (await api('/api/rede/unidades', { method: 'POST', body: { empresaId: emp.json.empresa.id, nome: 'Norte' } })).json.unidade.id;
  const senha = 'SenhaForte123';

  // Pessoa sem cargo não entra.
  const semCargo = await api('/api/rede/pessoas', { method: 'POST', body: { nome: 'Sem Cargo', email: 'sem@t.local', senha, acessos: [{ tipo: 'unidade', alvoId: U }] } });
  assert.equal(semCargo.status, 400, 'acesso exige cargo');

  // ─── 3. Atendente ──────────────────────────────────────────────────
  assert.equal((await api('/api/rede/pessoas', { method: 'POST', body: { nome: 'Ana Atendente', email: 'ana@t.local', senha, acessos: [{ tipo: 'unidade', alvoId: U, cargoId: cargo('Atendente').id }] } })).status, 200);
  const ana = novoCliente();
  assert.equal((await ana.entrar('ana@t.local', senha)).status, 200);
  const eu = (await ana('/api/rede/eu')).json;
  assert.equal(eu.dono, false);
  assert.ok(eu.permissoes.modulos.conversas?.includes('ver'));
  assert.equal(eu.permissoes.modulos.financeiro, undefined, 'atendente sem financeiro');

  // Toda rota do financeiro recusa a atendente, mesmo chamando a API direto.
  const financeiras = todas.filter((r) => permissaoDaRota(r.split(' ')[0], r.split(' ')[1].replace(/:[a-zA-Z]+/g, 'x'))?.modulo === 'financeiro');
  assert.ok(financeiras.length > 20, 'achou as rotas do financeiro');
  for (const r of financeiras) {
    const [m, p] = r.split(' ');
    const resp = await ana(p.replace(/:[a-zA-Z]+/g, 'x'), { method: m, body: m === 'GET' ? undefined : {} });
    assert.equal(resp.status, 403, `${r} recusa a atendente`);
  }
  for (const [m, p] of [['GET', '/api/customers/export.csv'], ['POST', '/api/whatsapp/connect'], ['POST', '/api/settings/ai'], ['GET', '/api/mcp/info'], ['DELETE', '/api/products/x'], ['GET', '/api/rede/pessoas'], ['GET', '/api/rede/auditoria']]) {
    assert.equal((await ana(p, { method: m, body: m === 'GET' ? undefined : {} })).status, 403, `${m} ${p} recusa a atendente`);
  }

  // A carga inicial vem sem o que ela não pode ver, no mesmo formato.
  const boot = (await ana('/api/bootstrap')).json;
  assert.deepEqual(boot.expenses, []);
  assert.deepEqual(boot.orders, []);
  assert.equal(boot.mcp.token, '', 'token do MCP não vai para a atendente');
  assert.ok(Array.isArray(boot.dailyClose.lowStock), 'formato mantido');
  assert.equal(boot.unifiedMetrics.finance.balance ?? 0, 0);
  assert.ok(Array.isArray(boot.contacts), 'clientes continuam');

  // O que ela pode, ela faz. E fica registrado.
  const c = await ana('/api/contacts', { method: 'POST', body: { name: 'Cliente da Ana', phone: '5531988887777' } });
  assert.equal(c.status, 200, c.text);
  const mudou = await ana(`/api/contacts/${c.json.id}`, { method: 'PATCH', body: { stage: 'proposta' } });
  assert.equal(mudou.status, 200, mudou.text);

  const aud = (await api(`/api/rede/auditoria?userId=${eu.pessoa.id}&limite=200`)).json.itens;
  const criou = aud.find((a) => a.metodo === 'POST' && a.caminho === '/api/contacts');
  assert.ok(criou && criou.user_nome === 'Ana Atendente' && criou.unidade_id === U, 'criação registrada com pessoa e unidade');
  const editou = aud.find((a) => a.metodo === 'PATCH' && a.entidade_id === c.json.id);
  assert.ok(editou, 'edição registrada');
  assert.equal(editou.antes.stage, 'novo', 'guarda o antes');
  assert.equal(editou.depois.stage, 'proposta', 'guarda o depois');
  assert.ok(aud.some((a) => a.tipo === 'acesso_negado' && a.modulo === 'financeiro'), 'tentativa negada registrada');
  assert.ok(aud.some((a) => a.tipo === 'login' && a.acao === 'login_ok'), 'login registrado');
  assert.equal((await api('/api/rede/auditoria/verificar')).json.integra, true, 'corrente íntegra no servidor');

  // ─── 4. Gestor de equipe ───────────────────────────────────────────
  const semFinanceiro = await api('/api/rede/cargos', {
    method: 'POST',
    body: {
      nome: 'Gerente sem caixa',
      icone: 'user-cog',
      cor: '#2563eb',
      permissoes: { modulos: { painel: ['ver'], conversas: ['ver', 'criar', 'editar'], clientes: ['ver', 'criar', 'editar', 'apagar'] }, especiais: ['gerenciar_equipe', 'ver_auditoria'], cards: ['fila'] },
    },
  });
  assert.equal(semFinanceiro.status, 200, semFinanceiro.text);
  await api('/api/rede/pessoas', { method: 'POST', body: { nome: 'Gil Gerente', email: 'gil@t.local', senha, acessos: [{ tipo: 'unidade', alvoId: U, cargoId: semFinanceiro.json.cargo.id }] } });
  const gil = novoCliente();
  await gil.entrar('gil@t.local', senha);

  const atendenteCargo = cargo('Atendente').id;
  const criaPessoa = (email, alvoId, cargoId) => gil('/api/rede/pessoas', { method: 'POST', body: { nome: 'Nova Pessoa', email, senha, acessos: [{ tipo: 'unidade', alvoId, cargoId }] } });
  // Atendente tem agenda e catálogo, que o Gil não tem: não pode dar.
  assert.equal((await criaPessoa('n1@t.local', U, atendenteCargo)).status, 400, 'não dá cargo com mais poder que o dele');
  const menor = await gil('/api/rede/cargos', { method: 'POST', body: { nome: 'Recepção', icone: 'phone', cor: '#16a34a', permissoes: { modulos: { conversas: ['ver', 'criar'] }, cards: ['fila'] } } });
  assert.equal(menor.status, 200, menor.text);
  assert.equal((await gil('/api/rede/cargos', { method: 'POST', body: { nome: 'Caixa', icone: 'wallet', cor: '#9333ea', permissoes: { modulos: { financeiro: ['ver'] } } } })).status, 403, 'não cria cargo acima do próprio poder');
  assert.equal((await gil(`/api/rede/cargos/${cargo('Atendente').id}`, { method: 'PATCH', body: { nome: 'Hackeado' } })).status, 403, 'não edita cargo que não criou');
  assert.equal((await criaPessoa('n2@t.local', outra, menor.json.cargo.id)).status, 400, 'não dá acesso a unidade que não gerencia');
  const nova = await criaPessoa('n3@t.local', U, menor.json.cargo.id);
  assert.equal(nova.status, 200, nova.text);

  // Gil vê só as pessoas da unidade dele.
  const vistas = (await gil('/api/rede/pessoas')).json.pessoas.map((p) => p.email);
  assert.ok(vistas.includes('ana@t.local') && vistas.includes('n3@t.local'));
  assert.ok(!vistas.includes('admin@teste.local'), 'o dono não aparece para o gestor');

  // Desativar derruba a sessão na hora e impede o login.
  const anaId = eu.pessoa.id;
  assert.equal((await gil(`/api/rede/pessoas/${anaId}/desativar`, { method: 'POST' })).status, 200);
  assert.equal((await ana('/api/contacts')).status, 401, 'sessão derrubada');
  assert.equal((await ana.entrar('ana@t.local', senha)).status, 401, 'desativada não entra');
  // O histórico dela continua.
  assert.ok((await api(`/api/rede/auditoria?userId=${anaId}`)).json.itens.length > 3, 'histórico mantido');
  assert.equal((await gil(`/api/rede/pessoas/${anaId}/reativar`, { method: 'POST' })).status, 200);
  assert.equal((await ana.entrar('ana@t.local', senha)).status, 200, 'reativada entra de novo');

  // Gil vê a auditoria só da unidade dele.
  const audGil = (await gil('/api/rede/auditoria?limite=500')).json.itens;
  assert.ok(audGil.length > 0 && audGil.every((a) => a.unidade_id === U), 'gestor vê só a auditoria da própria unidade');

  // Cargo em uso não se apaga.
  assert.equal((await api(`/api/rede/cargos/${semFinanceiro.json.cargo.id}`, { method: 'DELETE' })).status, 409);

  console.log(`✅ Cargos, permissões, gestor de equipe e auditoria funcionando (${financeiras.length} rotas do financeiro recusadas à atendente).`);
} finally {
  stop();
}
